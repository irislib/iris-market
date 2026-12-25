package to.iris.market

import android.Manifest
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** A photo chosen for a conversation. It leaves this device only with Send, locked for the people in the chat. */
internal class ChatPhotoDraft(val file: PreparedListingFile) {
    val thumbnail: Bitmap? = file.thumbnail()
    /** Set once it is uploaded, so trying again never sends it twice. */
    var link: String? = null
    companion object { const val LIMIT = 6 }
}

/** What the bytes are, whatever the sender calls them. */
internal fun isPhoto(bytes: ByteArray): Boolean {
    fun starts(vararg values: Int, at: Int = 0) = bytes.size >= at + values.size && values.indices.all { bytes[at + it].toInt() and 0xff == values[it] }
    return starts(0xff, 0xd8, 0xff) || starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) || starts(0x47, 0x49, 0x46, 0x38) ||
        starts(0x52, 0x49, 0x46, 0x46) && starts(0x57, 0x45, 0x42, 0x50, at = 8)
}
internal const val CHAT_THUMBNAIL_EDGE = 640
internal const val CHAT_FULLSCREEN_EDGE = 2560

/** Large enough to look at closely, small enough for this phone. */
internal fun decodePhoto(bytes: ByteArray, maxEdge: Int = CHAT_FULLSCREEN_EDGE): Bitmap {
    require(isPhoto(bytes))
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    require(bounds.outWidth > 0 && bounds.outHeight > 0)
    val sample = computeInSampleSize(bounds.outWidth, bounds.outHeight, maxEdge)
    return requireNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample }))
}

/** Adds photos from the library or the camera. */
@Composable internal fun ChatPhotoButton(photos: SnapshotStateList<ChatPhotoDraft>, enabled: Boolean, setProblem: (String?) -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val camera = remember { CameraPhoto(context) }
    var preparing by remember { mutableStateOf(false) }
    var choosing by remember { mutableStateOf(false) }
    val unusable = "Could not use that photo. Choose another one."
    fun prepare(chosen: List<Uri>, done: () -> Unit = {}) {
        if (chosen.isEmpty()) return
        preparing = true; setProblem(null)
        scope.launch {
            try {
                for (uri in chosen.take(ChatPhotoDraft.LIMIT - photos.size)) {
                    try { photos += withContext(Dispatchers.IO) { ChatPhotoDraft(prepareListingFile(context, uri, "Photo")) } }
                    catch (e: CancellationException) { throw e }
                    catch (_: Exception) { setProblem(unusable) }
                    catch (_: OutOfMemoryError) { setProblem(unusable) }
                }
            } finally { done(); preparing = false }
        }
    }
    val library = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(ChatPhotoDraft.LIMIT)) { prepare(it) }
    val takePhoto = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { taken -> if (taken) prepare(listOf(camera.uri), camera::delete) else camera.delete() }
    fun openCamera() { runCatching { takePhoto.launch(camera.uri) }.onFailure { setProblem("The camera could not be opened.") } }
    val allowCamera = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { if (it) openCamera() }
    fun openLibrary() = library.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
    val hasCamera = context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
    Box {
        FilledTonalIconButton({ if (hasCamera) choosing = true else openLibrary() }, Modifier.testTag("chatPhotos"), enabled = enabled && !preparing && photos.size < ChatPhotoDraft.LIMIT) {
            if (preparing) CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp) else Icon(Icons.Filled.PhotoCamera, "Add photos")
        }
        DropdownMenu(choosing, { choosing = false }) {
            DropdownMenuItem({ Text("Choose photos") }, { choosing = false; openLibrary() }, leadingIcon = { Icon(Icons.Filled.PhotoLibrary, null) })
            DropdownMenuItem({ Text("Take a photo") }, {
                choosing = false
                if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) openCamera() else allowCamera.launch(Manifest.permission.CAMERA)
            }, leadingIcon = { Icon(Icons.Filled.PhotoCamera, null) })
        }
    }
}

/** The chosen photos above the text field. */
@Composable internal fun ChatPhotoStrip(photos: SnapshotStateList<ChatPhotoDraft>, sending: Boolean) =
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = 8.dp).testTag("chatPhotoDraft"), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        photos.toList().forEachIndexed { index, photo ->
            Box(Modifier.size(76.dp).clip(RoundedCornerShape(14.dp)).background(Mint)) {
                photo.thumbnail?.let { Image(remember(photo) { it.asImageBitmap() }, "Photo ${index + 1}", Modifier.fillMaxSize(), contentScale = ContentScale.Crop) }
                IconButton({ photos.remove(photo) }, Modifier.align(Alignment.TopEnd).size(34.dp), enabled = !sending) { Icon(Icons.Filled.Cancel, "Remove photo ${index + 1}", Modifier.background(Cream, CircleShape), tint = Ink) }
            }
        }
        if (sending) { CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp); Text("Sending…", color = Muted, style = MaterialTheme.typography.bodySmall) }
    }

/** A photo or file in a message. A picture from somebody you never answered waits for a tap. */
@Composable internal fun ChatFileView(file: MessageFile, open: Boolean, model: MarketModel) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var photo by remember(file) { mutableStateOf(model.privatePhoto(file, CHAT_THUMBNAIL_EDGE)) }
    var working by remember(file) { mutableStateOf(false) }
    var failed by remember(file) { mutableStateOf(false) }
    var large by remember(file) { mutableStateOf(false) }
    if (!file.image) {
        val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { target ->
            if (target != null) scope.launch {
                working = true; failed = false
                try { val bytes = model.openPrivateFile(file.nhash); withContext(Dispatchers.IO) { requireNotNull(context.contentResolver.openOutputStream(target)).use { it.write(bytes) } } }
                catch (e: CancellationException) { throw e } catch (_: Exception) { failed = true } finally { working = false }
            }
        }
        FilledTonalButton({ save.launch(file.name) }, enabled = !working) { Icon(Icons.Filled.FileDownload, null); Spacer(Modifier.width(8.dp)); Text(if (failed) "Not available. Try again" else "Save ${file.name}") }
        return
    }
    fun load() = scope.launch {
        working = true; failed = false
        try { photo = model.openPrivatePhoto(file, CHAT_THUMBNAIL_EDGE) } catch (e: CancellationException) { throw e } catch (_: Exception) { failed = true } catch (_: OutOfMemoryError) { failed = true } finally { working = false }
    }
    LaunchedEffect(file, open) { if (open && photo == null) load() }
    val shown = photo
    Box(Modifier.size(220.dp, 165.dp).clip(RoundedCornerShape(14.dp)).background(Cream).clickable(enabled = !working) { if (shown != null) large = true else load() }
        .then(if (shown != null) Modifier.semantics { contentDescription = "Open photo" } else Modifier), contentAlignment = Alignment.Center) {
        if (shown != null) Image(remember(shown) { shown.asImageBitmap() }, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        else Text(if (working) "Opening photo…" else if (failed) "Photo not available. Try again" else "Show photo", Modifier.padding(12.dp), color = Ink, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center, style = MaterialTheme.typography.bodyMedium)
    }
    if (large && shown != null) ChatPhotoPage(file, shown, model) { large = false }
}

/** One photo as large as the screen. Pinch or tap twice for details. */
@Composable private fun ChatPhotoPage(file: MessageFile, preview: Bitmap, model: MarketModel, close: () -> Unit) = Dialog(close, DialogProperties(usePlatformDefaultWidth = false)) {
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    val full by produceState<Bitmap?>(model.privatePhoto(file, CHAT_FULLSCREEN_EDGE), file) {
        if (value == null) {
            value = try { model.openPrivatePhoto(file, CHAT_FULLSCREEN_EDGE) }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { null }
            catch (_: OutOfMemoryError) { null }
        }
    }
    val photo = full ?: preview
    Box(Modifier.fillMaxSize().background(Color.Black)) {
        Image(remember(photo) { photo.asImageBitmap() }, "Photo", Modifier.fillMaxSize()
            .pointerInput(Unit) { detectTapGestures(onDoubleTap = { if (scale > 1f) { scale = 1f; offset = Offset.Zero } else scale = 2.5f }) }
            .pointerInput(Unit) { detectTransformGestures { _, pan, zoom, _ -> scale = (scale * zoom).coerceIn(1f, 5f); offset = if (scale == 1f) Offset.Zero else offset + pan * scale } }
            .graphicsLayer { scaleX = scale; scaleY = scale; translationX = offset.x; translationY = offset.y }, contentScale = ContentScale.Fit)
        IconButton(close, Modifier.align(Alignment.TopEnd).systemBarsPadding().padding(12.dp).background(Color.Black.copy(alpha = .55f), CircleShape)) { Icon(Icons.Filled.Close, "Close photo", tint = Color.White) }
    }
}
