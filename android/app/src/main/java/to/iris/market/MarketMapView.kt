package to.iris.market

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.net.http.SslError
import android.view.MotionEvent
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebSettings
import androidx.compose.runtime.*
import androidx.compose.foundation.layout.*
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal object MapStoragePreferences {
    val cacheOptions = listOf(64, 128, 256, 512)
    private const val PREFS = "market-map"
    private const val KEY_CACHE = "cache_mib"

    fun cacheMiB(context: Context): Int {
        val value = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getInt(KEY_CACHE, 512)
        return if (value in cacheOptions) value else 512
    }

    fun setCacheMiB(context: Context, value: Int) {
        if (value !in cacheOptions) return
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putInt(KEY_CACHE, value).apply()
    }

    fun clearDownloadedMaps() {
        runCatching { WebStorage.getInstance().deleteOrigin("https://market.iris.to") }
    }
}

internal fun Listing.hasMapLocation(): Boolean =
    coordinates?.let { it.size == 2 && it.all(Double::isFinite) && kotlin.math.abs(it[0]) <= 180 && kotlin.math.abs(it[1]) <= 90 } == true ||
        !serviceAreas.isNullOrBlank()

private open class MapPageClient(private val failed: MutableState<Boolean>, pages: WebPages) : RestartingWebClient(pages) {
    override fun onPageStarted(view: WebView?, url: String?, icon: android.graphics.Bitmap?) {
        failed.value = false
        view?.visibility = View.INVISIBLE
    }
    override fun onPageCommitVisible(view: WebView?, url: String?) {
        if (!failed.value && trustedMap(url)) view?.visibility = View.VISIBLE
    }
    private fun unavailable(view: WebView?) {
        view?.stopLoading()
        view?.visibility = View.INVISIBLE
        failed.value = true
    }
    override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
        if (request?.isForMainFrame == true) unavailable(view)
    }
    override fun onReceivedHttpError(view: WebView?, request: WebResourceRequest?, errorResponse: WebResourceResponse?) {
        if (request?.isForMainFrame == true) unavailable(view)
    }
    override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
        handler?.cancel()
        unavailable(view)
    }
}

@Composable private fun MapFrame(modifier: Modifier, failed: Boolean, retry: () -> Unit, content: @Composable () -> Unit) {
    Box(modifier) {
        content()
        if (failed) Surface(Modifier.matchParentSize(), color = MaterialTheme.colorScheme.surface) {
            Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                val offline = rememberOffline()
                var gone by remember { mutableStateOf(false) }
                LaunchedEffect(offline) { if (gone && !offline) retry(); gone = offline }
                Text(if (offline) "You’re offline. The map opens once you’re connected again." else "Map unavailable", Modifier.padding(horizontal = 24.dp), style = MaterialTheme.typography.bodyMedium)
                if (!offline) OutlinedButton(onClick = retry) { Text("Retry") }
            }
        }
    }
}

private fun trustedMap(url: String?): Boolean = runCatching {
    val uri=Uri.parse(url ?: return false)
    uri.scheme=="https" && uri.host=="market.iris.to" && uri.port==-1 && uri.userInfo==null && uri.path in setOf("/native-map", "/native-map.html")
}.getOrDefault(false)

/** Only ready/marker-id messages are exposed. No keys, credentials or private messages. */
private class MapBridge(private val scope: CoroutineScope) {
    var web: WebView?=null
    var listings: List<Listing> = emptyList()
    var onSelect: (Listing)->Unit={}
    var onArea: (JSONArray)->Unit={}
    @JavascriptInterface fun discover(data:String) {
        if(data.length>4096) return
        web?.post { if(trustedMap(web?.url)) runCatching { JSONArray(data) }.getOrNull()?.takeIf { it.length()<=256 }?.let(onArea) }
    }
    var dark=false
    var cacheMiB=512
    var fitKey=""
    var loaded=false
    private var lastPayload=""
    private var lastFitKey: String?=null
    private var lastSentListings: List<Listing>? = null
    private var lastSentDark: Boolean? = null
    private var lastSentCacheMiB: Int? = null
    private var lastSentFitKey: String? = null
    private var sendJob: Job? = null
    @JavascriptInterface fun ready() { web?.post { if(trustedMap(web?.url)) {loaded=true;lastPayload="";lastSentListings=null;send()} } }
    @JavascriptInterface fun select(id: String) { if(id.length>230) return; web?.post { if(trustedMap(web?.url)) listings.firstOrNull{it.id==id}?.let(onSelect) } }
    fun navigated() {loaded=false;lastPayload="";lastFitKey=null;lastSentListings=null;sendJob?.cancel()}
    fun dispose() { sendJob?.cancel(); sendJob = null }
    fun send() {
        val view=web ?: return
        if(!loaded || !trustedMap(view.url)) return
        val curListings = listings
        val curDark = dark
        val curCacheMiB = cacheMiB
        val curFitKey = fitKey
        // Short-circuit BEFORE serializing JSON when inputs haven't changed.
        if (lastSentListings === curListings && lastSentDark == curDark && lastSentCacheMiB == curCacheMiB && lastSentFitKey == curFitKey) return
        lastSentListings = curListings
        lastSentDark = curDark
        lastSentCacheMiB = curCacheMiB
        lastSentFitKey = curFitKey
        val shouldFit = lastFitKey != curFitKey
        sendJob?.cancel()
        sendJob = scope.launch(Dispatchers.Default) {
            val array = JSONArray()
            var areaBytes = 0
            curListings.take(1000).forEach { listing ->
                val row = JSONObject().put("id", listing.id).put("title", listing.title.take(160))
                listing.coordinates?.takeIf { it.size == 2 && it.all(Double::isFinite) && kotlin.math.abs(it[0]) <= 180 && kotlin.math.abs(it[1]) <= 90 }
                    ?.let { row.put("coordinates", JSONArray(it)) }
                listing.serviceAreas?.let { raw ->
                    val size = raw.toByteArray(Charsets.UTF_8).size
                    if (size <= 32832 && areaBytes + size <= 1048576) runCatching { JSONObject(raw) }.getOrNull()?.let { areas ->
                        row.put("serviceAreas", areas); areaBytes += size
                    }
                }
                if (!row.has("coordinates") && !row.has("serviceAreas")) return@forEach
                listing.imageUrl?.takeIf { it.length <= 8192 }?.let { photo ->
                    val url = Uri.parse(photo)
                    if (url.scheme == "https" && !url.host.isNullOrEmpty() && url.userInfo == null) row.put("imageUrl", photo)
                }
                if (listing.price.isNotBlank()) row.put("priceLabel", listing.displayPrice.take(160))
                array.put(row)
            }
            val options = if (shouldFit) ",{fit:true}" else ""
            val script = "document.querySelector('.map-storage')?.setAttribute('hidden','');window.marketMap?.setListings($array$options);window.marketMap?.setDark($curDark);window.marketMap?.setCacheMiB?.($curCacheMiB);"
            withContext(Dispatchers.Main.immediate) {
                if (web !== view || !loaded || !trustedMap(view.url)) return@withContext
                if (!shouldFit && script == lastPayload) return@withContext
                lastFitKey = curFitKey
                lastPayload = script
                view.evaluateJavascript(script, null)
            }
        }
    }
}
@SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
@Composable fun MarketMapView(listings: List<Listing>, onSelect:(Listing)->Unit, modifier: Modifier=Modifier, fitKey: String="", onArea:(JSONArray)->Unit={}) {
    val context=LocalContext.current
    val scope=rememberCoroutineScope()
    val dark=MaterialTheme.colorScheme.background.luminance()<.5f
    val cacheMiB=remember(context) { MapStoragePreferences.cacheMiB(context) }
    val bridge=remember(scope) { MapBridge(scope) }
    val failed=remember { mutableStateOf(false) }
    val pages=remember { WebPages() }
    val callback by rememberUpdatedState(onSelect)
    val areaCallback by rememberUpdatedState(onArea)
    WebViewLifecycle { bridge.web }
    DisposableEffect(bridge) {onDispose {bridge.dispose();areaCallback(JSONArray());bridge.web?.apply {stopLoading();removeJavascriptInterface("MarketMapBridge");destroy()};bridge.web=null}}
    MapFrame(modifier,failed.value,{bridge.web?.reload()}) {
    key(pages.current) { AndroidView(modifier=Modifier.fillMaxSize(),factory={
        WebView(context).apply {
            fillPage();settings.javaScriptEnabled=true;settings.domStorageEnabled=true
            settings.allowFileAccess=false;settings.allowContentAccess=false
            settings.mixedContentMode=WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.javaScriptCanOpenWindowsAutomatically=false
            setOnTouchListener { view, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE -> view.parent?.requestDisallowInterceptTouchEvent(true)
                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> view.parent?.requestDisallowInterceptTouchEvent(false)
                }
                false
            }
            addJavascriptInterface(bridge,"MarketMapBridge")
            webViewClient=object:MapPageClient(failed,pages) {
                override fun onPageStarted(view:WebView?,url:String?,icon:android.graphics.Bitmap?) {super.onPageStarted(view,url,icon);bridge.navigated()}
                override fun shouldOverrideUrlLoading(view:WebView?,request:WebResourceRequest?):Boolean {
                    val url=request?.url?.toString()
                    if(request?.isForMainFrame==true && trustedMap(url)) return false
                    if(request?.hasGesture()==true && request.isForMainFrame && request.url.scheme=="https") runCatching {context.startActivity(Intent(Intent.ACTION_VIEW,request.url))}
                    return true
                }
            }
            bridge.onArea={areaCallback(it)};bridge.web=this;bridge.listings=listings;bridge.dark=dark;bridge.cacheMiB=cacheMiB;bridge.fitKey=fitKey;bridge.onSelect={callback(it)}
            loadUrl("https://market.iris.to/native-map?native=1&cache=$cacheMiB&theme=${if(dark) "dark" else "light"}")
        }
    },update={bridge.listings=listings;bridge.dark=dark;bridge.cacheMiB=cacheMiB;bridge.fitKey=fitKey;bridge.onSelect={callback(it)};bridge.send()}) }
    }
}

private fun trustedShipmentMap(url: String?): Boolean = trustedMap(url) && runCatching {
    Uri.parse(url).getQueryParameter("mode") == "shipment"
}.getOrDefault(false)

private class ShipmentBridge {
    var web: WebView? = null
    /** The route the core prepared for the map: no owner, courier, address or order. */
    var route: String? = null
    var dark = false
    private var loaded = false
    private var lastPayload = ""
    @JavascriptInterface fun ready() { web?.post { if (trustedShipmentMap(web?.url)) { loaded = true; lastPayload = ""; send() } } }
    fun navigated() { loaded = false; lastPayload = "" }
    fun send() {
        val view = web ?: return
        if (!loaded || !trustedShipmentMap(view.url)) return
        val script = "window.marketMap?.setShipment(${route ?: "{\"stops\":[]}"});window.marketMap?.setDark($dark);"
        if (script == lastPayload) return
        lastPayload = script; view.evaluateJavascript(script, null)
    }
}

/** Separate route-only renderer. No listing discovery, identities, tokens or signing bridge. */
@SuppressLint("SetJavaScriptEnabled")
@Composable fun ShipmentMapView(route: String, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val dark = MaterialTheme.colorScheme.background.luminance() < .5f
    val cacheMiB = remember(context) { MapStoragePreferences.cacheMiB(context) }
    val bridge = remember { ShipmentBridge() }
    val failed = remember { mutableStateOf(false) }
    val pages = remember { WebPages() }
    WebViewLifecycle { bridge.web }
    DisposableEffect(bridge) {
        onDispose { bridge.route = null; bridge.web?.apply { stopLoading(); removeJavascriptInterface("MarketMapBridge"); destroy() }; bridge.web = null }
    }
    MapFrame(modifier, failed.value, { bridge.web?.reload() }) {
    key(pages.current) { AndroidView(modifier = Modifier.fillMaxSize(), factory = {
        WebView(context).apply {
            fillPage(); settings.javaScriptEnabled = true; settings.domStorageEnabled = true
            settings.allowFileAccess = false; settings.allowContentAccess = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.javaScriptCanOpenWindowsAutomatically = false
            addJavascriptInterface(bridge, "MarketMapBridge")
            webViewClient = object : MapPageClient(failed, pages) {
                override fun onPageStarted(view: WebView?, url: String?, icon: android.graphics.Bitmap?) { super.onPageStarted(view,url,icon); bridge.navigated() }
                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = request?.isForMainFrame != true || !trustedShipmentMap(request.url.toString())
            }
            bridge.web = this; bridge.route = route; bridge.dark = dark
            loadUrl("https://market.iris.to/native-map?native=1&mode=shipment&cache=$cacheMiB&theme=${if (dark) "dark" else "light"}")
        }
    }, update = { bridge.route = route; bridge.dark = dark; bridge.send() }) }
    }
}
