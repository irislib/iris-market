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
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject

private fun trustedArea(url:String?):Boolean=runCatching {
    val uri=Uri.parse(url ?: return false)
    uri.scheme=="https" && uri.host=="market.iris.to" && uri.port==-1 && uri.userInfo==null && uri.path in setOf("/native-map","/native-map.html") && uri.getQueryParameter("mode")=="area"
}.getOrDefault(false)

private class AreaBridge {
    var web:WebView?=null
    var current:String?=null
    var changed:(String?)->Unit={}
    var locate:(String)->Unit={}
    var placed:(String)->Unit={}
    var ready by mutableStateOf(false)
    var closed=false
    var navigation=0
    @JavascriptInterface fun areaReady(){web?.post {if(!closed&&trustedArea(web?.url)){ready=true;send()}}}
    @JavascriptInterface fun areaChanged(raw:String){if(raw.toByteArray(Charsets.UTF_8).size>32832)return;web?.post {
        if(!closed&&trustedArea(web?.url))runCatching {
            val value=if(raw=="null")null else JSONObject(raw).also { require(it.length()==2&&it.has("pickup")&&it.has("destination")) }.toString()
            current=value;changed(value)
        }
    }}
    @JavascriptInterface fun areaPlace(name:String){if(name.isBlank()||name.length>120)return;web?.post {if(!closed&&trustedArea(web?.url))placed(name)}}
    @JavascriptInterface fun locate(id:String){if(id.isEmpty()||id.length>20||!id.all(Char::isDigit))return;web?.post {if(!closed&&ready&&trustedArea(web?.url))locate.invoke(id)}}
    fun send(){
        if(!closed&&ready&&trustedArea(web?.url)){
            val payload=current?.let {runCatching {JSONObject(it).toString()}.getOrNull()} ?: "null"
            web?.evaluateJavascript("window.marketArea?.setValue($payload);",null)
        }
    }
    fun location(id:String,point:JSONArray?){if(!closed&&ready&&trustedArea(web?.url))web?.evaluateJavascript("window.marketArea?.setLocation(${JSONObject.quote(id)},${point ?: "null"});",null)}
}

/** One explicit fix for a local coverage draft; no route messages or background watch. */
@SuppressLint("SetJavaScriptEnabled")
@Composable fun ServiceAreaEditor(value:String?,change:(String?)->Unit,close:()->Unit,/** The name of a searched pickup place. */ placed:(String)->Unit={}) {
    val context=LocalContext.current
    val bridge=remember {AreaBridge().also {it.current=value}}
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
    bridge.placed=placed
    bridge.locate={id->pending?.let {finish(it,null)};pending=id
        if(ContextCompat.checkSelfPermission(context,Manifest.permission.ACCESS_COARSE_LOCATION)==PackageManager.PERMISSION_GRANTED||ContextCompat.checkSelfPermission(context,Manifest.permission.ACCESS_FINE_LOCATION)==PackageManager.PERMISSION_GRANTED)locate(id)
        else permission.launch(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION,Manifest.permission.ACCESS_FINE_LOCATION))}
    WebViewLifecycle { bridge.web }
    DisposableEffect(bridge){onDispose {bridge.closed=true;listener?.let {runCatching {manager.removeUpdates(it)}};handler.removeCallbacksAndMessages(null);bridge.web?.apply {stopLoading();removeJavascriptInterface("MarketMapBridge");destroy()};bridge.web=null}}
    Dialog(onDismissRequest=close,properties=DialogProperties(usePlatformDefaultWidth=false,decorFitsSystemWindows=false)) {
        PageBars()
        Surface(Modifier.fillMaxSize()) {Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
            Row(Modifier.fillMaxWidth().padding(horizontal=16.dp)) {Text("Service areas",style=MaterialTheme.typography.titleLarge,modifier=Modifier.weight(1f));TextButton(onClick=close){Text("Done")}}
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
                    override fun shouldOverrideUrlLoading(view:WebView?,request:WebResourceRequest?):Boolean=request?.isForMainFrame!=true||!trustedArea(request.url.toString())
                    override fun onReceivedError(view:WebView?,request:WebResourceRequest?,error:WebResourceError?){if(request?.isForMainFrame==true)failed=true}
                    override fun onReceivedHttpError(view:WebView?,request:WebResourceRequest?,response:WebResourceResponse?){if(request?.isForMainFrame==true)failed=true}
                    override fun onReceivedSslError(view:WebView?,handler:SslErrorHandler?,error:android.net.http.SslError?){handler?.cancel();failed=true}
                }
                loadUrl("https://market.iris.to/native-map?native=1&mode=area&theme=${if(dark)"dark" else "light"}")
            }},update={
                // Until then it would flash in the wrong colors, or show the browser's own error page.
                it.visibility=if(bridge.ready&&!failed)View.VISIBLE else View.INVISIBLE;if(bridge.ready)it.evaluateJavascript("window.marketArea?.setDark($dark);",null)})}
                if(!bridge.ready&&!failed) CircularProgressIndicator(Modifier.align(Alignment.Center),color=Muted)}
        }}
    }
}
