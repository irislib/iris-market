package to.iris.market

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URI

enum class Appearance { System, Light, Dark }

val Cream: Color @Composable get() = MaterialTheme.colorScheme.background
val Ink: Color @Composable get() = MaterialTheme.colorScheme.onSurface
val Action: Color @Composable get() = MaterialTheme.colorScheme.primary
val OnInk: Color @Composable get() = MaterialTheme.colorScheme.onPrimary
val Forest: Color @Composable get() = MaterialTheme.colorScheme.secondary
val Mint: Color @Composable get() = MaterialTheme.colorScheme.primaryContainer
val Sand: Color @Composable get() = MaterialTheme.colorScheme.tertiaryContainer
val Muted: Color @Composable get() = MaterialTheme.colorScheme.onSurfaceVariant
val Line: Color @Composable get() = MaterialTheme.colorScheme.outlineVariant
val White: Color @Composable get() = MaterialTheme.colorScheme.surfaceContainer

private val LightColors = lightColorScheme(
    primary = Color(0xFF252525), onPrimary = Color.White,
    primaryContainer = Color(0xFFF0EFF4), onPrimaryContainer = Color(0xFF222222),
    secondary = Color(0xFF252525), onSecondary = Color.White,
    secondaryContainer = Color(0xFFF0EFF4), onSecondaryContainer = Color(0xFF222222),
    tertiary = Color(0xFF252525), onTertiary = Color.White,
    tertiaryContainer = Color(0xFFF3F3F5), onTertiaryContainer = Color(0xFF222222),
    surface = Color(0xFFFFFFFF), surfaceContainer = Color(0xFFF7F7F8), surfaceContainerHigh = Color(0xFFF3F3F5),
    surfaceContainerHighest = Color(0xFFF0EFF4), surfaceContainerLow = Color(0xFFF7F7F8), surfaceContainerLowest = Color.White,
    surfaceDim = Color(0xFFE5E5E7), surfaceBright = Color.White, surfaceTint = Color(0xFF252525),
    background = Color.White, onSurface = Color(0xFF222222), onSurfaceVariant = Color(0xFF686868),
    onBackground = Color(0xFF222222), outline = Color(0xFF686868), outlineVariant = Color(0xFFE5E5E7),
    inverseSurface = Color(0xFF222222), inverseOnSurface = Color.White, inversePrimary = Color(0xFFF0EFF4),
    scrim = Color(0xFF18181B))
private val DarkColors = darkColorScheme(
    primary = Color(0xFFC2B5F5), onPrimary = Color(0xFF252036),
    primaryContainer = Color(0xFF2D293C), onPrimaryContainer = Color(0xFFEEEEF2),
    secondary = Color(0xFFC2B5F5), secondaryContainer = Color(0xFF2D293C), onSecondaryContainer = Color(0xFFEEEEF2),
    tertiary = Color(0xFFC2B5F5), tertiaryContainer = Color(0xFF292D36), onTertiaryContainer = Color(0xFFEEEEF2),
    surface = Color(0xFF14161B), surfaceContainer = Color(0xFF1D2027), surfaceContainerHigh = Color(0xFF292D36),
    surfaceContainerHighest = Color(0xFF292D36), surfaceContainerLow = Color(0xFF1D2027), surfaceContainerLowest = Color(0xFF14161B),
    background = Color(0xFF14161B), onSurface = Color(0xFFEEEEF2), onSurfaceVariant = Color(0xFFA5A8B3),
    onBackground = Color(0xFFEEEEF2), outline = Color(0xFFA5A8B3), outlineVariant = Color(0xFF343842))

@Composable fun MarketTheme(dark: Boolean, content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = if (dark) DarkColors else LightColors,
        typography = Typography(
            headlineLarge = MaterialTheme.typography.headlineLarge.copy(fontSize = 34.sp, lineHeight = 38.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-1.2).sp),
            headlineMedium = MaterialTheme.typography.headlineMedium.copy(fontSize = 28.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-.7).sp),
            titleLarge = MaterialTheme.typography.titleLarge.copy(fontSize = 23.sp, letterSpacing = (-.5).sp),
            bodyLarge = MaterialTheme.typography.bodyLarge.copy(fontSize = 16.sp, lineHeight = 23.sp)), content = content)
}

@Composable fun IrisMark(modifier: Modifier = Modifier) {
    val paths = remember { listOf(
        PathParser().parsePathString("M10.14 45.13A25.5 25.5 0 0 1 39.88 7.75L41.49 2.8L47.13 19.3L34.72 23.63L36.33 18.69A14 14 0 0 0 20 39.21Z").toPath(),
        PathParser().parsePathString("M53.86 18.87A25.5 25.5 0 0 1 24.12 56.25L22.51 61.2L16.87 44.7L29.28 40.37L27.67 45.31A14 14 0 0 0 44 24.79Z").toPath()
    ) }
    Canvas(modifier) {
        val scale = minOf(size.width, size.height) / 64f
        withTransform({ scale(scale, scale, pivot = Offset.Zero) }) {
            val gradient = Brush.sweepGradient(listOf(Color(0xFFF43F5E), Color(0xFFF75E34), Color(0xFFF98216), Color(0xFFFAB615), Color(0xFFB1CA2E), Color(0xFF33C658), Color(0xFF14BD9A), Color(0xFF0BB1D7), Color(0xFF2A93EB), Color(0xFF4F78F6), Color(0xFF7E62F6), Color(0xFFB750B6), Color(0xFFF43F5E)), Offset(32f,32f))
            paths.forEach { drawPath(it, gradient) }
        }
    }
}

/** The one button a page is about, or an equal choice beside it. */
@Composable internal fun MarketButton(text: String, modifier: Modifier = Modifier, primary: Boolean = true, enabled: Boolean = true, onClick: () -> Unit) {
    val shape = RoundedCornerShape(15.dp)
    if (primary) Button(onClick, modifier.fillMaxWidth().heightIn(min = 50.dp), enabled, shape) { Text(text) }
    else FilledTonalButton(onClick, modifier.fillMaxWidth().heightIn(min = 50.dp), enabled, shape) { Text(text) }
}

/** Whether this device has a connection at all. */
@Composable internal fun rememberOffline(): Boolean {
    val network = LocalContext.current.getSystemService(android.net.ConnectivityManager::class.java)
    var connected by remember { mutableStateOf(network?.activeNetwork != null) }
    var offline by remember { mutableStateOf(false) }
    DisposableEffect(network) {
        val seen = object : android.net.ConnectivityManager.NetworkCallback() {
            override fun onAvailable(value: android.net.Network) { connected = true }
            override fun onLost(value: android.net.Network) { connected = false }
        }
        val listening = runCatching { network?.registerDefaultNetworkCallback(seen) }.isSuccess
        onDispose { if (listening) runCatching { network?.unregisterNetworkCallback(seen) } }
    }
    // Going from Wi-Fi to mobile data takes a moment and is no news.
    LaunchedEffect(connected) { if (!connected) kotlinx.coroutines.delay(2_000); offline = !connected }
    return offline
}
@Composable internal fun OfflineNote() {
    if (rememberOffline()) Row(Modifier.fillMaxWidth().background(Sand).padding(horizontal = 20.dp, vertical = 9.dp).testTag("offlineNote"), Arrangement.Center, Alignment.CenterVertically) {
        Icon(Icons.Filled.CloudOff, null, Modifier.size(17.dp)); Spacer(Modifier.width(9.dp))
        Text("You’re offline. What you send goes out later.", style = MaterialTheme.typography.bodyMedium)
    }
}

/** Keeps a field together with what belongs to it, such as its button, above the keyboard while somebody types. */
@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable internal fun Modifier.staysAboveKeyboard(): Modifier {
    val reveal = remember { BringIntoViewRequester() }
    var typing by remember { mutableStateOf(false) }
    val keyboard = WindowInsets.ime.getBottom(androidx.compose.ui.platform.LocalDensity.current)
    LaunchedEffect(typing, keyboard) { if (typing && keyboard > 0) reveal.bringIntoView() }
    return onFocusChanged { typing = it.hasFocus }.bringIntoViewRequester(reveal)
}

/** Whatever a tap opens slides up over the page. It closes by itself only when somebody sends it away. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable internal fun MarketSheet(close: () -> Unit, whole: Boolean = true, tall: Boolean = false, content: @Composable ColumnScope.() -> Unit) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = whole)
    val scope = rememberCoroutineScope()
    ModalBottomSheet(onDismissRequest = {
        // A swipe before the sheet has come to rest reports it as sent away, wherever it goes.
        if (sheet.targetValue == SheetValue.Hidden) close() else scope.launch { sheet.show() }
        // Under the status bar an almost whole sheet would grow with every step up, and take seconds to come to rest.
    }, modifier = Modifier.statusBarsPadding(), sheetState = sheet, containerColor = Cream) {
        OfflineNote()
        // A page that is still loading would open as a thin strip and stay that way.
        if (tall) Column(Modifier.fillMaxHeight(), content = content) else content()
    }
}

/** A page's title and its way back. */
@Composable internal fun PageHeader(title: String, action: String, close: () -> Unit) = Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
    Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
    TextButton(onClick = close) { Text(action) }
}

@Composable fun EmptyView(title: String, body: String, icon: ImageVector, action: String? = null, onAction: () -> Unit = {}) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 30.dp, vertical = 46.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Surface(color = Mint, shape = RoundedCornerShape(28.dp)) { Icon(icon, null, Modifier.padding(24.dp).size(34.dp), tint = Forest) }
        Spacer(Modifier.height(22.dp)); Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(9.dp)); Text(body, color = Muted, style = MaterialTheme.typography.bodyMedium,
            textAlign = androidx.compose.ui.text.style.TextAlign.Center)
        if (action != null) { Spacer(Modifier.height(12.dp)); TextButton(onClick = onAction) { Text(action) } }
    }
}

@Composable fun ListingArt(listing: Listing, demo: Boolean, modifier: Modifier = Modifier) {
    if(listing.externalOrder!=null) {
        Box(modifier.background(MaterialTheme.colorScheme.surfaceContainerLow), contentAlignment=Alignment.Center) {
            Column(horizontalAlignment=Alignment.CenterHorizontally) {
                Text("₿",fontSize=24.sp,fontWeight=FontWeight.Bold)
                Text(listing.externalOrder.platform,style=MaterialTheme.typography.bodySmall,maxLines=1)
            }
        }
        return
    }
    val photo by produceState<Bitmap?>(null, listing.imageUrl, demo) {
        value = null
        if (!demo && listing.imageUrl != null) value = withContext(Dispatchers.IO) { loadPhoto(listing.imageUrl) }
    }
    if (photo != null) Image(photo!!.asImageBitmap(), listing.title, modifier.background(White), contentScale = ContentScale.Fit)
    else ListingPlaceholder(listing, modifier)
}

@Composable internal fun ListingPlaceholder(listing: Listing, modifier: Modifier = Modifier) = BoxWithConstraints(modifier.background(White), contentAlignment = Alignment.Center) {
    val service = listing.category.trim().lowercase() in setOf("service", "services", "help", "skills", "jobs", "delivery", "errands")
    Icon(if (service) Icons.Default.Work else Icons.Default.LocalOffer, contentDescription = null,
        modifier = Modifier.size(minOf(maxWidth, maxHeight) * 0.24f), tint = Color.Gray.copy(alpha = 0.20f))
}

/** As large as the photos people can add to a listing. */
private const val PHOTO_BYTES = 8 * 1024 * 1024
internal fun loadPhoto(source: String, edge: Int = 900): Bitmap? = runCatching {
    val url = URI(source).toURL()
    // The demo on this computer has its own photos.
    if (url.protocol != "https" && !(BuildConfig.DEBUG && url.host == "127.0.0.1")) return null
    val c = url.openConnection() as HttpURLConnection
    c.connectTimeout = 6_000; c.readTimeout = 6_000; c.instanceFollowRedirects = false
    try {
        if (c.responseCode != 200 || c.contentLengthLong > PHOTO_BYTES) return null
        val bytes = c.inputStream.use { input ->
            val out = ByteArrayOutputStream(); val chunk = ByteArray(16_384)
            while (true) { val count = input.read(chunk); if (count < 0) break
                if (out.size() + count > PHOTO_BYTES) return null
                out.write(chunk, 0, count) }
            out.toByteArray()
        }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val factor = maxOf(1, maxOf(bounds.outWidth, bounds.outHeight) / edge)
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = factor })
    } finally { c.disconnect() }
}.getOrNull()
