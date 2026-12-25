package to.iris.market

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import org.json.JSONArray
import org.json.JSONObject

@Composable fun MarketField(value:String, change:(String)->Unit, label:String, lines:Int=1,
    hint:String?=null, keyboard:KeyboardType=KeyboardType.Text) {
    OutlinedTextField(value=value,onValueChange=change,label={Text(label)},
        placeholder=if(hint!=null) {{Text(hint)}} else null,
        modifier=Modifier.fillMaxWidth(),singleLine=lines==1,minLines=lines,
        shape=RoundedCornerShape(14.dp), keyboardOptions=KeyboardOptions(keyboardType=keyboard),
        colors=OutlinedTextFieldDefaults.colors(unfocusedBorderColor=Line,focusedBorderColor=Forest,
            unfocusedContainerColor=White,focusedContainerColor=White))
}

@Composable fun SettingsView(state:MarketSnapshot,model:MarketModel,busy:Boolean,done:()->Unit) {
    val aiTest by model.aiTest.collectAsStateWithLifecycle()
    val testFocus=LocalFocusManager.current
    var testQuery by remember { mutableStateOf("bicycle") }
    var testListing by remember { mutableStateOf("City bicycle in working condition.") }
    val initial=remember { JSONObject(state.settings) }
    val clipboard=LocalClipboardManager.current
    val imageProxy=remember { initial.optJSONObject("image_proxy") ?: JSONObject() }
    var proxyEnabled by remember { mutableStateOf(imageProxy.optBoolean("enabled",true)) }
    var proxyURL by remember { mutableStateOf(imageProxy.optString("url","https://imgproxy.iris.to")) }
    val ai=remember { initial.optJSONObject("ai") ?: JSONObject() }
    var enabled by remember { mutableStateOf(ai.optBoolean("enabled")) }
    var provider by remember { mutableStateOf(ai.optString("provider","compatible")) }
    val local = NativeAIReadiness.isLocal(provider)
    val compact = provider == CompactSearchFiles.PROVIDER
    val downloadBytes = if(compact) CompactSearchFiles.bytes else LocalModelManifest.BYTES
    val downloadSize = if(compact) "96 MB" else LocalModelManifest.SIZE_LABEL
    val localModel by model.localStateFor(provider).collectAsStateWithLifecycle()
    var endpoint by remember { mutableStateOf(ai.optString("base_url","https://api.openai.com/v1")) }
    var modelName by remember { mutableStateOf(ai.optString("model")) }
    var currency by remember { mutableStateOf(initial.optString("currency", "EUR")) }
    var currencyMenu by remember { mutableStateOf(false) }
    var presetID by remember { mutableStateOf(NativePreferences.matching(provider, endpoint).id) }
    val preset = NativePreferences.providers.first { it.id == presetID }
    var modelMenu by remember { mutableStateOf(false) }
    var customModel by remember { mutableStateOf(preset.models.none { it.first == modelName }) }
    val uri = LocalUriHandler.current
    var key by remember { mutableStateOf("") };var replaceKey by remember { mutableStateOf(false) }
    var providerMenu by remember { mutableStateOf(false) };var advanced by remember { mutableStateOf(false) }
    var servers by remember { mutableStateOf((initial.optJSONArray("relays") ?: JSONArray()).let { a -> (0 until a.length()).joinToString("\n"){a.getString(it)} }) }
    val settings = remember(initial, imageProxy, enabled, provider, local, compact, endpoint, modelName, currency, servers, proxyEnabled, proxyURL) {
        JSONObject(initial.toString()).put("ai", JSONObject().put("enabled", enabled).put("provider", provider)
            .put("base_url", if (local) "" else endpoint.trim()).put("model", if (compact) CompactSearchFiles.ID else if (local) LocalModelManifest.ID else modelName.trim())
            .put("interests", initial.optJSONObject("ai")?.optString("interests") ?: "")
            .put("curate_feed", initial.optJSONObject("ai")?.optBoolean("curate_feed", true) ?: true))
            .put("currency", currency)
            .put("relays", JSONArray(servers.lines().map { it.trim() }.filter { it.isNotEmpty() }))
            .put("image_proxy", JSONObject(imageProxy.toString()).put("enabled", proxyEnabled).put("url", proxyURL.trim()))
    }
    val settingsJSON = remember(settings) { settings.toString() }
    val originalSettingsJSON = remember { settingsJSON }
    val owner = remember { state.publicKey }
    var aiIntentEpoch by remember { mutableStateOf(model.aiIntentEpoch) }
    val latestSave by rememberUpdatedState(newValue = { if(owner == model.state.value.publicKey && (settingsJSON != originalSettingsJSON || replaceKey)) model.saveSettings(JSONObject(settingsJSON), provider, key, replaceKey, expectedAIIntent=aiIntentEpoch,onIntentCommitted={committed -> aiIntentEpoch=maxOf(aiIntentEpoch,committed)}) {} })
    DisposableEffect(Unit) { model.aiPreferencesEditing = true; onDispose { model.clearAITest(); latestSave(); model.aiPreferencesEditing = false } }
    LaunchedEffect(settingsJSON,key,testQuery,testListing) { model.clearAITest() }
    LaunchedEffect(settingsJSON, key, replaceKey) { delay(650); if(settingsJSON != originalSettingsJSON || replaceKey) { latestSave(); replaceKey = false } }
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).imePadding().padding(horizontal=24.dp).padding(bottom=30.dp),verticalArrangement=Arrangement.spacedBy(14.dp)) {
        Row(verticalAlignment=Alignment.CenterVertically) {
            Icon(Icons.Filled.Settings,null,tint=Forest);Spacer(Modifier.width(10.dp));Text("AI settings",style=MaterialTheme.typography.titleLarge,fontWeight=FontWeight.SemiBold)
        }
        Row(verticalAlignment=Alignment.CenterVertically) {
            Text("AI search",modifier=Modifier.weight(1f),fontWeight=FontWeight.Medium)
            Switch(checked=enabled,onCheckedChange={enabled=it},modifier=Modifier.testTag("enableAI"))
        }
        if(state.demo) Text("Preview stays offline. AI search is unavailable here.",color=Muted,style=MaterialTheme.typography.bodySmall)
        if(!local&&!localModel.available&&NativeAIReadiness.canSelectLocalOnTap(provider,modelName,endpoint)) Text("On-device AI needs a downloaded, verified model.",color=Muted,style=MaterialTheme.typography.bodySmall)
        Surface(color=Mint,shape=RoundedCornerShape(16.dp)) {
            Text(if(local) "Listing searches run on this device. No cloud fallback." else "Sends your search and public listing text to this provider.",
                Modifier.padding(16.dp),style=MaterialTheme.typography.bodySmall)
        }
        Box {
            OutlinedButton(onClick={providerMenu=true},modifier=Modifier.fillMaxWidth().height(52.dp),shape=RoundedCornerShape(14.dp)) {
                Text(preset.label)
                Spacer(Modifier.weight(1f));Icon(Icons.Filled.ExpandMore,null)
            }
            DropdownMenu(expanded=providerMenu,onDismissRequest={providerMenu=false}) {
                NativePreferences.providers.forEach { choice ->
                    DropdownMenuItem(text={Text(choice.label)},onClick={presetID=choice.id;provider=choice.provider;endpoint=choice.endpoint;modelName=choice.models.firstOrNull()?.first ?: "";customModel=choice.models.isEmpty();providerMenu=false;key="";replaceKey=false})
                }
            }
        }
        if(local) {
            Text(if(compact) "Searches listings on this device. Home shows all listings." else "Gemma 4 E2B",fontWeight=FontWeight.Medium)
            when(localModel.phase) {
                LocalModelPhase.ABSENT -> {
                    Button(enabled=!state.demo,onClick={model.downloadLocalModel(provider)}) { Icon(Icons.Filled.Download,null);Spacer(Modifier.width(8.dp));Text("Download · $downloadSize") }
                    Text("Keep the app open during download.",color=Muted,style=MaterialTheme.typography.bodySmall)
                }
                LocalModelPhase.DOWNLOADING -> {
                    LinearProgressIndicator(progress={ (localModel.bytes.toDouble()/downloadBytes).toFloat() },modifier=Modifier.fillMaxWidth())
                    Row(verticalAlignment=Alignment.CenterVertically) {
                        Text("${localModel.bytes*100/downloadBytes}% · ${localModel.bytes/1_000_000} / ${downloadBytes/1_000_000} MB",Modifier.weight(1f),style=MaterialTheme.typography.bodySmall)
                        TextButton(onClick={model.cancelLocalModelDownload(provider)}) { Text("Cancel") }
                    }
                }
                LocalModelPhase.DOWNLOADED -> Row(verticalAlignment=Alignment.CenterVertically) {
                    Text("Downloaded · $downloadSize",Modifier.weight(1f),style=MaterialTheme.typography.bodySmall)
                    TextButton(onClick={model.deleteLocalModel(provider)}) { Icon(Icons.Filled.Delete,null);Spacer(Modifier.width(6.dp));Text("Delete") }
                }
                else -> {
                    Row(verticalAlignment=Alignment.CenterVertically) {
                        Text(when(localModel.phase) {
                            LocalModelPhase.VERIFYING -> "Checking model"
                            LocalModelPhase.LOADING -> "Loading model"
                            LocalModelPhase.REVIEWING -> "Reviewing ${localModel.reviewed} of ${localModel.total}"
                            else -> "Removing model"
                        },Modifier.weight(1f),style=MaterialTheme.typography.bodySmall)
                        if(localModel.phase!=LocalModelPhase.DELETING && !aiTest.busy) TextButton(onClick=model::cancelLocalAI) { Text("Stop") }
                    }
                }
            }
            localModel.error?.let { Text(it,color=MaterialTheme.colorScheme.error,style=MaterialTheme.typography.bodySmall) }
        } else {
        if(presetID in listOf("custom", "ollama")) MarketField(endpoint,{endpoint=it;key="";replaceKey=false},"Service URL",keyboard=KeyboardType.Uri)
        if(preset.models.isNotEmpty()) Box {
            OutlinedButton(onClick={modelMenu=true}) { Text(if(customModel) "Custom model" else preset.models.firstOrNull { it.first==modelName }?.second ?: modelName) }
            DropdownMenu(expanded=modelMenu,onDismissRequest={modelMenu=false}) {
                preset.models.forEach { choice -> DropdownMenuItem(text={Text(choice.second)},onClick={modelName=choice.first;customModel=false;modelMenu=false}) }
                DropdownMenuItem(text={Text("Custom model")},onClick={customModel=true;modelMenu=false})
            }
        }
        if(customModel || preset.models.isEmpty()) MarketField(modelName,{modelName=it},"Model name")
        if(provider!="ollama") OutlinedTextField(value=key,onValueChange={key=it;replaceKey=true},label={Text("API key")},placeholder={Text("Saved keys stay on this device")},
            visualTransformation=PasswordVisualTransformation(),modifier=Modifier.fillMaxWidth(),singleLine=true,shape=RoundedCornerShape(14.dp))
        preset.keyURL?.let { url -> TextButton(onClick={uri.openUri(url)}) { Text(if(presetID=="systemone") "Service details" else "Get an API key") } }
        preset.infoURL?.let { url -> TextButton(onClick={uri.openUri(url)}) { Text(if(presetID=="gemini") "Provider terms · EEA conditions apply" else "Models and usage") } }
        }
        MarketField(testQuery,{testQuery=it},"Test search")
        MarketField(testListing,{testListing=it},"Example listing",lines=2)
        Text("Use sample text. This test does not change your feed.",color=Muted,style=MaterialTheme.typography.bodySmall)
        Row(verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(12.dp)) {
            Button(enabled=!busy&&!aiTest.busy&&!state.demo&&NativeAITestInput(testQuery,testListing).validationError==null&&NativeAIReadiness.canEnable(provider,modelName,endpoint,localModel.available),onClick={
                testFocus.clearFocus()
                val runTest={model.testAI(NativeAITestInput(testQuery,testListing))}
                if(settingsJSON!=originalSettingsJSON||replaceKey) model.saveSettings(JSONObject(settingsJSON),provider,key,replaceKey,expectedAIIntent=aiIntentEpoch,done=runTest) else runTest()
                replaceKey=false
            },modifier=Modifier.testTag("aiSandboxTest")) { Text("Test") }
            if(aiTest.busy) { Text("Testing…",color=Muted);TextButton(onClick={model.clearAITest()},modifier=Modifier.testTag("aiSandboxStop")){Text("Stop")} }
        }
        aiTest.result?.let { result -> Text(result.summary(preset.label),style=MaterialTheme.typography.bodySmall,modifier=Modifier.testTag("aiSandboxResult"));result.error?.let {Text(it,color=Muted,style=MaterialTheme.typography.bodySmall)} }
        aiTest.error?.let { Text(it,color=Muted,style=MaterialTheme.typography.bodySmall,modifier=Modifier.testTag("aiSandboxError")) }
        Box {
            OutlinedButton(onClick={currencyMenu=true}) { Text("Display currency · $currency") }
            DropdownMenu(expanded=currencyMenu,onDismissRequest={currencyMenu=false}) { NativePreferences.currencies.forEach { choice -> DropdownMenuItem(text={Text(choice)},onClick={currency=choice;currencyMenu=false}) } }
        }
        HorizontalDivider(color=Line)
        Text("Photos",fontWeight=FontWeight.Medium)
        Row(verticalAlignment=Alignment.CenterVertically) {
            Text("Load photos privately",modifier=Modifier.weight(1f))
            Switch(checked=proxyEnabled,onCheckedChange={proxyEnabled=it})
        }
        if(proxyEnabled) MarketField(proxyURL,{proxyURL=it},"Go-between address",keyboard=KeyboardType.Uri)
        Text("Photos come smaller and through a go-between, so the sites that keep them don’t see you.",color=Muted,style=MaterialTheme.typography.bodySmall)
        TextButton(onClick={advanced=!advanced}) { Text(if(advanced) "Hide connection details" else "Connection details");Icon(Icons.Filled.ExpandMore,null) }
        if(advanced) {
            MarketField(servers,{servers=it},"Message servers · one address per line",lines=3)
            Text(state.status,color=Muted,style=MaterialTheme.typography.bodySmall)
            state.error?.let { Text(it,color=MaterialTheme.colorScheme.error,style=MaterialTheme.typography.bodySmall) }
            state.profile?.let { profile ->
                Text(profile.graphLabel,style=MaterialTheme.typography.bodySmall)
                Text(profile.coverage,color=Muted,style=MaterialTheme.typography.bodySmall)
                profile.error?.let { Text(it,color=MaterialTheme.colorScheme.error,style=MaterialTheme.typography.bodySmall) }
            }
            if(state.publicKey.isNotBlank()) TextButton(onClick={clipboard.setText(AnnotatedString(state.publicKey))}) {
                Icon(Icons.Filled.ContentCopy,null,Modifier.size(16.dp));Spacer(Modifier.width(7.dp));Text("Copy profile ID")
            }
            Text("Iris Market · ${BuildConfig.VERSION_NAME}",color=Muted,style=MaterialTheme.typography.labelSmall)
        }
        if(state.demo) Text("Preview makes no provider or network requests.",color=Muted,style=MaterialTheme.typography.bodySmall)
    }
}
