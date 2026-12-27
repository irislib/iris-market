package to.iris.market

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.*
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject

/** Where an address probably is when its text names no town: the other end of the trip, or where the driver works. */
internal fun placeNear(other: List<Double>?, listing: Listing? = null): String = JSONObject().apply {
    (other ?: listing?.coordinates?.takeIf { listing.serviceAreas == null })?.let { put("point", JSONArray(it)) }
    if (other == null) listing?.serviceAreas?.let { runCatching { put("area", JSONObject(it).getJSONObject("pickup")) } }
    listing?.location?.takeIf(String::isNotBlank)?.let { put("town", it) }
}.toString()

private fun trustedPrivatePlace(url:String?):Boolean=runCatching {
    val uri=Uri.parse(url ?: return false)
    uri.scheme=="https" && uri.host=="market.iris.to" && uri.port==-1 && uri.userInfo==null && uri.path in setOf("/native-map","/native-map.html") && uri.getQueryParameter("mode")=="place"
}.getOrDefault(false)

private class PrivatePlaceBridge {
    var web:WebView?=null
    var current:String?=null
    var near:String?=null
    var changed:(String?)->Unit={}
    var locate:(String)->Unit={}
    var ready by mutableStateOf(false)
    var closed=false
    var navigation=0
    @JavascriptInterface fun placeReady(){web?.post {if(!closed&&trustedPrivatePlace(web?.url)){ready=true;send()}}}
    private var approximate=false
    /** Comes before the place it is about. */
    @JavascriptInterface fun placeApproximate(value:Boolean){web?.post {approximate=value}}
    @JavascriptInterface fun placeChanged(raw:String){if(raw.toByteArray(Charsets.UTF_8).size>4096)return;web?.post {
        if(!closed&&trustedPrivatePlace(web?.url))runCatching {
            val value=if(raw=="null")null else JSONObject(raw).also { require(it.keys().asSequence().all {key->key in setOf("label","address","coordinates")});val place=OrderDeliveryPlace.parse(it);require(place.label.length<=120&&place.address.length<=500);place.coordinates?.let {point->require(point.size==2&&point.all(Double::isFinite)&&kotlin.math.abs(point[0])<=180&&kotlin.math.abs(point[1])<=90)} }.toString()
            current=value;changed(if(approximate&&value!=null)JSONObject(value).put("approximate",true).toString() else value)
        }
    }}
    @JavascriptInterface fun requestLocation(id:String){if(id.isEmpty()||id.length>20||!id.all(Char::isDigit))return;web?.post {if(!closed&&ready&&trustedPrivatePlace(web?.url))locate.invoke(id)}}
    fun send(){
        if(!closed&&ready&&trustedPrivatePlace(web?.url)){
            val payload=current?.let {runCatching {JSONObject(it).toString()}.getOrNull()} ?: "null"
            web?.evaluateJavascript("window.marketPlace?.setNear?.(${near?.let {JSONObject(it).toString()} ?: "null"});window.marketPlace?.setValue($payload);",null)
        }
    }
    fun location(id:String,point:JSONArray?){if(!closed&&ready&&trustedPrivatePlace(web?.url))web?.evaluateJavascript("window.marketPlace?.setLocation(${JSONObject.quote(id)},${point ?: "null"});",null)}
}

/** One explicit fix for a local coverage draft; no route messages or background watch. */
@SuppressLint("SetJavaScriptEnabled")
@Composable fun PrivatePlaceMapEditor(value:String?,change:(String?)->Unit,near:String?=null,close:()->Unit) {
    val context=LocalContext.current
    // What the place is for. Choosing one changes its label.
    val title=remember {runCatching {JSONObject(value.orEmpty())}.getOrNull()?.let {place->place.optString("label").takeUnless {it.isBlank()||it=="Meeting point"||it==place.optString("address")}} ?: "Choose a place"}
    val bridge=remember {PrivatePlaceBridge().also {it.current=value;it.near=near}}
    val latestChange by rememberUpdatedState(change)
    val handler=remember {Handler(Looper.getMainLooper())}
    val manager=remember {context.getSystemService(Context.LOCATION_SERVICE) as LocationManager}
    var listener by remember {mutableStateOf<LocationListener?>(null)}
    var pending by remember {mutableStateOf<String?>(null)}
    var failed by remember {mutableStateOf(false)}
    val pages=remember {WebPages()}
    var error by remember {mutableStateOf<String?>(null)}
    val dark=MaterialTheme.colorScheme.background.luminance()<.5f
    fun finish(id:String,point:JSONArray?) {if(pending!=id)return;listener?.let {runCatching {manager.removeUpdates(it)}};listener=null;pending=null;bridge.location(id,point)}
    fun locate(id:String) {
        error=null
        val precise=ContextCompat.checkSelfPermission(context,Manifest.permission.ACCESS_FINE_LOCATION)==PackageManager.PERMISSION_GRANTED
        val approximate=ContextCompat.checkSelfPermission(context,Manifest.permission.ACCESS_COARSE_LOCATION)==PackageManager.PERMISSION_GRANTED
        if(!precise&&!approximate){finish(id,null);return}
        val next=object:LocationListener {
            override fun onLocationChanged(location:Location) {
                if(bridge.closed||pending!=id)return
                if(!location.latitude.isFinite()||!location.longitude.isFinite()||android.os.SystemClock.elapsedRealtimeNanos()-location.elapsedRealtimeNanos>120_000_000_000L)return
                finish(id,JSONArray(listOf(location.longitude,location.latitude)))
            }
            override fun onProviderEnabled(provider:String){}
            override fun onProviderDisabled(provider:String){}
            @Deprecated("Deprecated in Android") override fun onStatusChanged(provider:String?,status:Int,extras:Bundle?){}
        }
        listener=next
        try {
            val providers=(if(precise)listOf(LocationManager.NETWORK_PROVIDER,LocationManager.GPS_PROVIDER) else listOf(LocationManager.NETWORK_PROVIDER)).filter {manager.isProviderEnabled(it)}
            if(providers.isEmpty()){error="Location unavailable. Choose a point on the map.";finish(id,null)}
            else {providers.forEach {manager.requestSingleUpdate(it,next,Looper.getMainLooper())};handler.postDelayed({finish(id,null)},10000)}
        }catch(_:SecurityException){finish(id,null)}
    }
    val permission=rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {result->pending?.let {id->if(result.values.any {it})locate(id) else finish(id,null)}}
    bridge.changed={latestChange(it)}
    bridge.locate={id->pending?.let {finish(it,null)};pending=id
        if(ContextCompat.checkSelfPermission(context,Manifest.permission.ACCESS_COARSE_LOCATION)==PackageManager.PERMISSION_GRANTED||ContextCompat.checkSelfPermission(context,Manifest.permission.ACCESS_FINE_LOCATION)==PackageManager.PERMISSION_GRANTED)locate(id)
        else permission.launch(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION,Manifest.permission.ACCESS_FINE_LOCATION))}
    WebViewLifecycle { bridge.web }
    DisposableEffect(bridge){onDispose {bridge.closed=true;listener?.let {runCatching {manager.removeUpdates(it)}};handler.removeCallbacksAndMessages(null);bridge.web?.apply {stopLoading();removeJavascriptInterface("MarketMapBridge");destroy()};bridge.web=null}}
    Dialog(onDismissRequest=close,properties=DialogProperties(usePlatformDefaultWidth=false,decorFitsSystemWindows=false)) {
        PageBars()
        Surface(Modifier.fillMaxSize()) {Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
            Row(Modifier.fillMaxWidth().padding(horizontal=16.dp)) {Text(title,style=MaterialTheme.typography.titleLarge,modifier=Modifier.weight(1f));TextButton(onClick=close){Text("Done")}}
            error?.let {Text(it,Modifier.padding(16.dp))}
            // The map comes by itself once there is a connection again.
            val offline=rememberOffline()
            LaunchedEffect(offline) {if(!offline&&failed){failed=false;bridge.ready=false;bridge.web?.reload()}}
            if(failed) {Text(if(offline)"You’re offline. The map opens once you’re connected again." else "Map unavailable",Modifier.padding(horizontal=24.dp,vertical=16.dp));if(!offline)OutlinedButton(onClick={failed=false;bridge.ready=false;bridge.web?.reload()},modifier=Modifier.padding(horizontal=24.dp)){Text("Retry")}}
            Box(Modifier.weight(1f).fillMaxWidth()) {key(pages.current) {AndroidView(modifier=Modifier.fillMaxSize(),factory={WebView(it).apply {
                fillPage();settings.javaScriptEnabled=true;settings.domStorageEnabled=true;settings.allowFileAccess=false;settings.allowContentAccess=false;settings.javaScriptCanOpenWindowsAutomatically=false;settings.mixedContentMode=WebSettings.MIXED_CONTENT_NEVER_ALLOW
                addJavascriptInterface(bridge,"MarketMapBridge");bridge.web=this
                webViewClient=object:RestartingWebClient(pages){
                    override fun onPageStarted(view:WebView?,url:String?,icon:android.graphics.Bitmap?){bridge.ready=false;bridge.navigation++;val generation=bridge.navigation;handler.postDelayed({if(!bridge.closed&&!bridge.ready&&bridge.navigation==generation)failed=true},12000)}
                    override fun shouldOverrideUrlLoading(view:WebView?,request:WebResourceRequest?):Boolean=request?.isForMainFrame!=true||!trustedPrivatePlace(request.url.toString())
                    override fun onReceivedError(view:WebView?,request:WebResourceRequest?,error:WebResourceError?){if(request?.isForMainFrame==true)failed=true}
                    override fun onReceivedHttpError(view:WebView?,request:WebResourceRequest?,response:WebResourceResponse?){if(request?.isForMainFrame==true)failed=true}
                    override fun onReceivedSslError(view:WebView?,handler:SslErrorHandler?,error:android.net.http.SslError?){handler?.cancel();failed=true}
                }
                loadUrl("https://market.iris.to/native-map?native=1&mode=place&theme=${if(dark)"dark" else "light"}")
            }},update={
                // Until then it would flash in the wrong colors, or show the browser's own error page.
                it.visibility=if(bridge.ready&&!failed)View.VISIBLE else View.INVISIBLE;if(bridge.ready)it.evaluateJavascript("window.marketPlace?.setDark($dark);",null)})}
                if(!bridge.ready&&!failed) CircularProgressIndicator(Modifier.align(Alignment.Center),color=Muted)}
        }}
    }
}

/** Names a map point that has no address yet. */
private fun pointName(point: List<Double>) = "%.4f, %.4f".format(java.util.Locale.ROOT, point[1], point[0])

@Composable fun PrivateDeliveryPlaceField(value: OrderDeliveryPlace, near: String? = null, change: (OrderDeliveryPlace) -> Unit) {
    val focus = LocalFocusManager.current
    // What the field said when the map point was chosen.
    var named by remember { mutableStateOf<String?>(null) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(value.label, style = MaterialTheme.typography.titleMedium)
        // An address wraps on screen but is one line, so return means done.
        OutlinedTextField(value.address, { text ->
            if ('\n' in text) focus.clearFocus()
            val address = text.replace("\n", "").take(500)
            if (address != value.address) {
                // A flat number or a door code describes the chosen point. A different address needs a new one.
                val chosen = named ?: value.address
                val same = address.isNotEmpty() && value.coordinates?.let { chosen == pointName(it) || addressContinues(address, chosen) } == true
                named = if (same) chosen else null
                change(value.copy(address = address, coordinates = if (same) value.coordinates else null))
            }
        }, Modifier.fillMaxWidth().testTag("deliveryPlaceAddress." + value.label.lowercase()), label = { Text("Address or meeting point") }, maxLines = 4,
            shape = RoundedCornerShape(14.dp), keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done), keyboardActions = KeyboardActions(onDone = { focus.clearFocus() }))
        val found = value.coordinates != null; val missing = !found && value.address.isNotBlank()
        if (found) Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(if (value.approximate) Icons.Filled.Info else Icons.Filled.CheckCircle, null, Modifier.size(16.dp), tint = if (value.approximate) LocalContentColor.current else Muted); Spacer(Modifier.width(6.dp))
            if (value.approximate) Text("Near this address. The map doesn’t know the number, so move the pin to the door.", style = MaterialTheme.typography.bodySmall)
            else Text("On the map", color = Muted, style = MaterialTheme.typography.bodySmall)
        }
        PlaceSearchButton(value, near = near, title = if (missing) "Find it on the map" else if (found) "Change on the map" else "Search places") {
            // The field keeps its own name; the map only fills in where it is.
            named = it.address; change(it.copy(label = value.label))
        }
        if (missing) Text("Then everyone in the order can follow it on the map.", color = Muted, style = MaterialTheme.typography.bodySmall)
    }
}

/** Search for a town, address or meeting point, then choose it on the map. Typed words stay until something is chosen. */
@Composable internal fun PlaceSearchButton(value: OrderDeliveryPlace, enabled: Boolean = true, title: String = "Search places", near: String? = null, choose: (OrderDeliveryPlace) -> Unit) {
    var draft by remember { mutableStateOf<OrderDeliveryPlace?>(null) }
    val start = value.copy(label = value.label.ifBlank { "Meeting point" })
    TextButton({ draft = start }, enabled = enabled) { Icon(Icons.Filled.Search, null, Modifier.size(18.dp)); Spacer(Modifier.width(7.dp)); Text(title) }
    draft?.let { open ->
        PrivatePlaceMapEditor(JSONObject().put("label", open.label).put("address", open.address).apply { open.coordinates?.let { put("coordinates", JSONArray(it)) } }.toString(),
            { raw -> if (raw != null) runCatching { OrderDeliveryPlace.parse(JSONObject(raw)) }.onSuccess { draft = it } }, near) {
            draft = null
            // A map point alone is enough: it is named by its coordinates when no address was typed.
            val point = open.coordinates
            val named = if (open.address.isBlank() && point?.size == 2) open.copy(address = pointName(point)) else open
            if (named.address.isNotBlank() && named != start) choose(named)
        }
    }
}
