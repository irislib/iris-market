package to.iris.market

import android.graphics.Bitmap
import androidx.compose.animation.core.animate
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.toSize
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** One photo to look at closely: what is at hand already, and the large one. */
internal class PhotoItem(val id: String, val preview: Bitmap?, val load: suspend () -> Bitmap?)

/** Where a photo is while somebody looks at it. The offset is measured from the middle of the screen. */
internal data class PhotoPlace(val scale: Float = 1f, val offset: Offset = Offset.Zero) {
    /** Zooms around one point, so what is under the fingers stays there. */
    fun zoomed(by: Float, at: Offset, pan: Offset, photo: Size, space: Size): PhotoPlace {
        val next = (scale * by).coerceIn(1f, CLOSEST)
        return PhotoPlace(next, at - (at - offset) * (next / scale) + pan).kept(photo, space)
    }
    /** Never farther than its own edge, so the photo can't get lost. */
    private fun kept(photo: Size, space: Size): PhotoPlace {
        val fit = if (photo.minDimension > 0f) minOf(space.width / photo.width, space.height / photo.height) else 1f
        val x = ((photo.width * fit * scale - space.width) / 2).coerceAtLeast(0f)
        val y = ((photo.height * fit * scale - space.height) / 2).coerceAtLeast(0f)
        return copy(offset = Offset(offset.x.coerceIn(-x, x), offset.y.coerceIn(-y, y)))
    }
    companion object { const val CLOSE = 2.5f; const val CLOSEST = 6f }
}

/** Photos that fill the screen. Swipe for the next one, pinch or tap twice for details. [close] gets the one looked at last. */
@Composable internal fun PhotoPages(title: String, photos: List<PhotoItem>, start: Int = 0, close: (Int) -> Unit) {
    val pages = rememberPagerState(start) { photos.size }
    var zoomed by remember { mutableStateOf(false) }
    val done = { close(pages.currentPage) }
    Dialog(done, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Box(Modifier.fillMaxSize().background(Color.Black).testTag("photoPages")) {
            HorizontalPager(pages, Modifier.fillMaxSize(), key = { photos[it].id }, userScrollEnabled = !zoomed) { index ->
                ZoomablePhoto(photos[index], if (photos.size > 1) "$title, photo ${index + 1} of ${photos.size}" else title, index == pages.currentPage) { if (index == pages.currentPage) zoomed = it }
            }
            IconButton(done, Modifier.align(Alignment.TopEnd).systemBarsPadding().padding(12.dp).background(Color.Black.copy(alpha = .55f), CircleShape)) { Icon(Icons.Filled.Close, "Close photo", tint = Color.White) }
            if (photos.size > 1) Text("${pages.currentPage + 1} / ${photos.size}", Modifier.align(Alignment.BottomCenter).systemBarsPadding().padding(14.dp).background(Color.Black.copy(alpha = .55f), CircleShape).padding(horizontal = 12.dp, vertical = 6.dp)
                .semantics { contentDescription = "Photo ${pages.currentPage + 1} of ${photos.size}" }, color = Color.White, style = MaterialTheme.typography.labelLarge)
        }
    }
}

@Composable private fun ZoomablePhoto(item: PhotoItem, label: String, current: Boolean, onZoom: (Boolean) -> Unit) {
    var tried by remember(item.id) { mutableStateOf(false) }
    val full by produceState<Bitmap?>(null, item.id) {
        value = try { item.load() } catch (e: CancellationException) { throw e } catch (_: Exception) { null } catch (_: OutOfMemoryError) { null }
        tried = true
    }
    val photo = full ?: item.preview
    var place by remember(item.id) { mutableStateOf(PhotoPlace()) }
    var space by remember { mutableStateOf(Size.Zero) }
    val scope = rememberCoroutineScope()
    val size by rememberUpdatedState(photo?.let { Size(it.width.toFloat(), it.height.toFloat()) } ?: Size.Zero)
    LaunchedEffect(current) { if (!current) place = PhotoPlace() }
    LaunchedEffect(current, place.scale > 1f) { if (current) onZoom(place.scale > 1f) }
    Box(Modifier.fillMaxSize().onSizeChanged { space = it.toSize(); place = PhotoPlace() }
        .pointerInput(item.id) {
            detectTapGestures(onDoubleTap = { tap ->
                val from = place.scale; val at = tap - Offset(space.width / 2, space.height / 2)
                scope.launch { animate(from, if (from > 1f) 1f else PhotoPlace.CLOSE) { value, _ -> place = place.zoomed(value / place.scale, at, Offset.Zero, size, space) } }
            })
        }
        .pointerInput(item.id) {
            // One finger belongs to the pages until the photo is zoomed.
            awaitEachGesture {
                awaitFirstDown(requireUnconsumed = false)
                do {
                    val event = awaitPointerEvent()
                    if (event.changes.count { it.pressed } > 1 || place.scale > 1f) {
                        val at = event.calculateCentroid(useCurrent = false)
                        if (at != Offset.Unspecified) place = place.zoomed(event.calculateZoom(), at - Offset(space.width / 2, space.height / 2), event.calculatePan(), size, space)
                        event.changes.forEach { if (it.positionChanged()) it.consume() }
                    }
                } while (event.changes.any { it.pressed })
            }
        }, contentAlignment = Alignment.Center) {
        if (photo != null) Image(remember(photo) { photo.asImageBitmap() }, label, Modifier.fillMaxSize().graphicsLayer { scaleX = place.scale; scaleY = place.scale; translationX = place.offset.x; translationY = place.offset.y }, contentScale = ContentScale.Fit)
        else if (tried) Text("Photo not available", color = Color.White)
        else CircularProgressIndicator(color = Color.White)
    }
}
