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
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

@Composable fun AccountSignInView(model: MarketModel, busy: Boolean, close: () -> Unit) {
    var showsSigner by remember { mutableStateOf(false) }
    var signerLink by remember { mutableStateOf("") }
    var secret by remember { mutableStateOf("") }
    val invitation by model.deviceLinkUrl.collectAsState()
    val state by model.state.collectAsState()
    val initialOwner = remember { state.publicKey }
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    LaunchedEffect(state.publicKey) { if (state.publicKey != initialOwner) close() }
    val context = LocalContext.current; val clipboard = LocalClipboardManager.current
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
            if (invitation != null) {
                Icon(Icons.Filled.Link, null, Modifier.size(44.dp), tint = Forest)
                Text("Open this link on a device signed in to Iris Chat.", color = Muted, textAlign = TextAlign.Center)
                Button(
                    onClick = { context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).apply { type = "text/plain"; putExtra(Intent.EXTRA_TEXT, invitation) }, "Share link")) },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                ) { Icon(Icons.Filled.Share, null); Spacer(Modifier.width(8.dp)); Text("Share link") }
                TextButton(onClick = { clipboard.setText(AnnotatedString(invitation!!)) }, modifier = Modifier.fillMaxWidth()) { Text("Copy link") }
                Text("Waiting for approval on your other device.", color = Muted, textAlign = TextAlign.Center)
            } else if (showsSigner) {
                IrisMark(Modifier.size(48.dp))
                OutlinedTextField(
                    value = signerLink,
                    onValueChange = { signerLink = it },
                    label = { Text("Signer connection link") },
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
                Button(onClick = { dismissKeyboard(); model.beginDeviceLink() }, enabled = !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                    Icon(Icons.Filled.Link, null); Spacer(Modifier.width(8.dp)); Text("Link this device")
                }
                OutlinedButton(onClick = { dismissKeyboard(); showsSigner = true }, enabled = !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Remote signer") }
                Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    HorizontalDivider(Modifier.weight(1f), color = Line)
                    Text("Or sign in with your secret key", color = Muted, style = MaterialTheme.typography.bodySmall)
                    HorizontalDivider(Modifier.weight(1f), color = Line)
                }
                OutlinedTextField(
                    value = secret,
                    onValueChange = { secret = it },
                    label = { Text("Secret key") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    shape = RoundedCornerShape(16.dp),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { submitSecret() }),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedButton(onClick = ::submitSecret, enabled = secret.isNotBlank() && !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Sign in") }
            }
        }
    }
}
