package to.iris.market

import android.content.Intent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

@Composable fun AccountSignInView(model: MarketModel, busy: Boolean, close: () -> Unit) {
    var showsSigner by remember { mutableStateOf(false) }
    var signerLink by remember { mutableStateOf("") }
    var secret by remember { mutableStateOf("") }
    val invitation by model.deviceLinkUrl.collectAsStateWithLifecycle()
    val state by model.state.collectAsStateWithLifecycle()
    val initialOwner = remember { state.publicKey }
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    LaunchedEffect(state.publicKey) { if (state.publicKey != initialOwner) close() }
    val context = LocalContext.current
    /** The profile in use here, which can come back with its key. Null until that is known. */
    var current by remember { mutableStateOf<String?>(null) }
    /** The key of the profile in use here should be saved first. */
    var leaving by remember { mutableStateOf(false) }
    var known by remember { mutableStateOf(false) }
    LaunchedEffect(initialOwner) {
        val (used, mine) = withContext(Dispatchers.IO) { runCatching { model.inUse() }.getOrDefault(false) to runCatching { model.profileBackupKey(initialOwner) != null }.getOrDefault(false) }
        if (used) current = state.people[initialOwner]?.name?.takeIf { it.isNotBlank() && it != "Unnamed user" } ?: "this profile"
        leaving = used && mine && !ProfileBackupReminder.isSaved(context, initialOwner)
        known = true
    }
    val clipboard = LocalClipboardManager.current
    DisposableEffect(model) { onDispose { model.closeDeviceLink(); model.cancelSignerPairing() } }
    fun dismissKeyboard() {
        focusManager.clearFocus()
        keyboardController?.hide()
    }
    fun submitSigner() {
        if (signerLink.isBlank() || busy) return
        dismissKeyboard()
        model.signIn(signerLink = signerLink.trim()) { signerLink = ""; close() }
    }
    fun submitSecret() {
        if (secret.isBlank() || busy) return
        dismissKeyboard()
        model.signIn(secret.trim()) { secret = ""; close() }
    }
    LaunchedEffect(secret, busy) {
        if (busy || !PastedText.looksLikeKey(secret)) return@LaunchedEffect
        val valid = withContext(Dispatchers.Default) { PastedText.isKey(secret) }
        if (valid && !busy) submitSecret()
    }
    Column(
        Modifier.fillMaxWidth().imePadding().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(Modifier.fillMaxWidth()) {
            Text("Sign in", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.align(Alignment.Center))
            TextButton(onClick = { dismissKeyboard(); close() }, modifier = Modifier.align(Alignment.CenterEnd)) { Text("Done") }
        }
        Column(
            Modifier.fillMaxWidth().widthIn(max = 420.dp).padding(top = 12.dp, bottom = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (!known) Spacer(Modifier.height(280.dp))
            else if (invitation != null) {
                Icon(Icons.Filled.Link, null, Modifier.size(44.dp), tint = Forest)
                Text("In Iris Chat on your other device, choose “Link device” and paste this link.", color = Muted, textAlign = TextAlign.Center)
                Button(
                    onClick = { context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).apply { type = "text/plain"; putExtra(Intent.EXTRA_TEXT, invitation) }, "Share link")) },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                ) { Icon(Icons.Filled.Share, null); Spacer(Modifier.width(8.dp)); Text("Share link") }
                TextButton(onClick = { clipboard.setText(AnnotatedString(invitation!!)) }, modifier = Modifier.fillMaxWidth()) { Text("Copy link") }
                // Nothing tells us that nobody is there, so say what else works instead of waiting in silence.
                var late by remember { mutableStateOf(false) }
                LaunchedEffect(invitation) { late = false; delay(60_000); late = true }
                Text(if (late) "No answer yet. Check that Iris Chat is open and online on your other device, or go back and use your 12 words or backup key." else "Waiting for approval on your other device.", color = if (late) LocalContentColor.current else Muted, textAlign = TextAlign.Center)
                TextButton(onClick = { model.closeDeviceLink() }, modifier = Modifier.fillMaxWidth()) { Text("Back") }
            } else if (leaving) {
                LeaveProfile(model, initialOwner, current ?: "this profile") { saved ->
                    leaving = false
                    // Nobody can sign in again without the key.
                    if (!saved) current = null
                }
            } else if (showsSigner) {
                IrisMark(Modifier.size(48.dp))
                OutlinedTextField(
                    value = signerLink,
                    onValueChange = { val whole = PastedText.isSignerLink(signerLink, it); signerLink = it; if (whole) submitSigner() },
                    label = { Text("Link from your signer app") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    shape = RoundedCornerShape(16.dp),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { submitSigner() }),
                    modifier = Modifier.fillMaxWidth(),
                )
                Button(onClick = ::submitSigner, enabled = signerLink.isNotBlank() && !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Connect signer") }
                TextButton(onClick = { dismissKeyboard(); model.cancelSignerPairing(); showsSigner = false; signerLink = "" }, modifier = Modifier.fillMaxWidth()) { Text("Back") }
            } else {
                IrisMark(Modifier.size(48.dp))
                OutlinedTextField(
                    value = secret,
                    // Enter on a real keyboard ends the words, because the field has room for several lines.
                    onValueChange = { if (it == secret + "\n") submitSecret() else { val whole = PastedText.isWords(secret, it); secret = it; if (whole) submitSecret() } },
                    label = { Text("12 words or backup key") },
                    visualTransformation = if (PastedText.hides(secret)) PasswordVisualTransformation() else VisualTransformation.None,
                    maxLines = 4,
                    shape = RoundedCornerShape(16.dp),
                    // No keyboard should learn these words.
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { submitSecret() }),
                    modifier = Modifier.fillMaxWidth(),
                )
                current?.let { Text("The wallet and orders of $it stay on this device. Sign in as $it again to open them.", Modifier.testTag("profileStays"), color = Muted, style = MaterialTheme.typography.bodySmall) }
                Text("Type the words you wrote down, with spaces between them. A device you still use shows them too: open Settings in the app, or your profile in a browser, then “Back up your profile”. A secret key from another app works as well.", color = Muted, style = MaterialTheme.typography.bodySmall)
                Button(onClick = ::submitSecret, enabled = secret.isNotBlank() && !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Sign in") }
                Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    HorizontalDivider(Modifier.weight(1f), color = Line)
                    Text("Other ways to sign in", color = Muted, style = MaterialTheme.typography.bodySmall)
                    HorizontalDivider(Modifier.weight(1f), color = Line)
                }
                OutlinedButton(onClick = { dismissKeyboard(); model.beginDeviceLink() }, enabled = !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                    Icon(Icons.Filled.Link, null); Spacer(Modifier.width(8.dp)); Text("Approve in Iris Chat")
                }
                OutlinedButton(onClick = { dismissKeyboard(); showsSigner = true }, enabled = !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Signer app") }
            }
        }
    }
}
