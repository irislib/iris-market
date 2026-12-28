package to.iris.market

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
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
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/** A photo or file chosen for a listing. It stays on this device until the listing is published. */
internal class ListingDraftFile(val file: PreparedListingFile) {
    val thumbnail: Bitmap? = file.thumbnail()
    var upload: ListingMediaUpload? = null
    companion object { const val LIMIT = 8 }
}

/** One photo for the camera app to fill in. It is gone again once the listing has it. */
internal class CameraPhoto(private val context: Context) {
    private val file = File(File(context.cacheDir, "listing-photos").apply { mkdirs() }, "photo.jpg")
    val uri: Uri get() = FileProvider.getUriForFile(context, "${context.packageName}.updates", file)
    fun delete() { file.delete() }
}

/** Adds photos from the library, the camera or files. The first photo is the cover. While they are being sent they stay as they are. */
@Composable internal fun ListingPhotosField(files: SnapshotStateList<ListingDraftFile>, preparing: Boolean, sending: Boolean, onHome: Boolean, setPreparing: (Boolean) -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val camera = remember { CameraPhoto(context) }
    var failed by remember { mutableStateOf(false) }
    fun prepare(chosen: List<Uri>, photos: Boolean, done: () -> Unit = {}) {
        if (chosen.isEmpty()) return
        setPreparing(true); failed = false
        scope.launch {
            try {
                for (uri in chosen.take(ListingDraftFile.LIMIT - files.size)) {
                    try { files += withContext(Dispatchers.IO) { ListingDraftFile(prepareListingFile(context, uri, if (photos) "Photo" else null)) } }
                    catch (e: CancellationException) { throw e }
                    catch (_: Exception) { failed = true }
                    catch (_: OutOfMemoryError) { failed = true }
                }
            } finally { done(); setPreparing(false) }
        }
    }
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(ListingDraftFile.LIMIT)) { prepare(it, true) }
    val documents = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { prepare(it, false) }
    val takePhoto = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { taken -> if (taken) prepare(listOf(camera.uri), true, camera::delete) else camera.delete() }
    val allowCamera = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { if (it) runCatching { takePhoto.launch(camera.uri) }.onFailure { failed = true } }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        // The last tile adds more, as long as there is room.
        val room = files.size < ListingDraftFile.LIMIT && !sending
        (files.toList() + if (room) listOf<ListingDraftFile?>(null) else emptyList()).chunked(3).forEach { row ->
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                row.forEach { item ->
                    Box(Modifier.weight(1f).aspectRatio(1f)) {
                        if (item == null) AddPhotoTile(files.isEmpty(), preparing, { photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                            if (context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) ({
                                if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) runCatching { takePhoto.launch(camera.uri) }.onFailure { failed = true }
                                else allowCamera.launch(Manifest.permission.CAMERA)
                            }) else null) { documents.launch(arrayOf("*/*")) }
                        else {
                            DraftTile(item, Modifier.fillMaxSize())
                            if (!sending) IconButton({ files.remove(item) }, Modifier.align(Alignment.TopEnd)) { Icon(Icons.Filled.Cancel, "Remove ${item.file.name}", Modifier.background(Cream, CircleShape), tint = Ink) }
                        }
                    }
                }
                repeat(3 - row.size) { Spacer(Modifier.weight(1f)) }
            }
        }
        Text(if (failed) "Could not use that file. Choose a photo, or a file under 8 MB." else if (onHome && files.isEmpty()) "Home shows listings with photos. People find others by searching." else "The first photo is the cover. Up to ${ListingDraftFile.LIMIT}.",
            color = if (failed) MaterialTheme.colorScheme.error else Muted, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable private fun AddPhotoTile(first: Boolean, preparing: Boolean, photos: () -> Unit, camera: (() -> Unit)?, file: () -> Unit) {
    var choosing by remember { mutableStateOf(false) }
    val edge = Muted.copy(alpha = .5f)
    val label = if (first) "Add photos" else "Add more photos"
    Column(Modifier.fillMaxSize().clip(RoundedCornerShape(14.dp)).drawBehind { drawRoundRect(edge, cornerRadius = CornerRadius(14.dp.toPx()), style = Stroke(2.dp.toPx() * 2, pathEffect = PathEffect.dashPathEffect(floatArrayOf(6.dp.toPx(), 5.dp.toPx())))) }
        .clickable(enabled = !preparing) { choosing = true }.testTag("listingUpload").semantics(mergeDescendants = true) { contentDescription = label },
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(7.dp, Alignment.CenterVertically)) {
        if (preparing) CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp) else Icon(Icons.Filled.PhotoCamera, null)
        Text(if (first) "Add photos" else "Add more", Modifier.clearAndSetSemantics {}, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
        DropdownMenu(choosing, { choosing = false }) {
            DropdownMenuItem({ Text("Choose photos") }, { choosing = false; photos() }, leadingIcon = { Icon(Icons.Filled.PhotoLibrary, null) })
            if (camera != null) DropdownMenuItem({ Text("Take a photo") }, { choosing = false; camera() }, leadingIcon = { Icon(Icons.Filled.PhotoCamera, null) })
            DropdownMenuItem({ Text("Choose a file") }, { choosing = false; file() }, leadingIcon = { Icon(Icons.Filled.Folder, null) })
        }
    }
}

@Composable private fun DraftTile(item: ListingDraftFile, modifier: Modifier) = Box(modifier.clip(RoundedCornerShape(14.dp)).background(Mint), contentAlignment = Alignment.Center) {
    if (item.thumbnail != null) Image(remember(item) { item.thumbnail.asImageBitmap() }, item.file.name, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
    else Column(Modifier.padding(6.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Icon(Icons.Filled.Description, null); Text(item.file.name, style = MaterialTheme.typography.labelSmall, maxLines = 2, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
    }
}

/** The chosen photos on the review page. */
@Composable internal fun ListingDraftPhotos(files: List<ListingDraftFile>) {
    if (files.isNotEmpty()) Row(Modifier.horizontalScroll(rememberScrollState()).semantics { contentDescription = "${files.size} ${if (files.size == 1) "photo or file" else "photos or files"}" }, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        files.forEach { DraftTile(it, Modifier.size(150.dp)) }
    }
}

/** Photos of a published listing. Swipe for more. */
@Composable internal fun ListingPhotosView(listing: Listing, demo: Boolean) {
    val photos = if (demo) emptyList() else listing.allPhotos
    val pages = rememberPagerState { photos.size }
    val scope = rememberCoroutineScope()
    var large by remember { mutableStateOf(false) }
    Box(Modifier.fillMaxWidth().height(if (photos.isEmpty()) 120.dp else if (photos.size > 1) 340.dp else 285.dp).clip(RoundedCornerShape(24.dp)).testTag("listingPhotos")) {
        if (photos.isEmpty()) ListingPlaceholder(listing, Modifier.fillMaxSize())
        else HorizontalPager(pages, Modifier.fillMaxSize(), key = { photos.getOrNull(it) ?: it }) { index -> photos.getOrNull(index)?.let { ListingPhoto(it, listing) { large = true } } }
        if (photos.size > 1) Text("${pages.currentPage + 1} / ${photos.size}", Modifier.align(Alignment.BottomEnd).padding(14.dp).background(Color.Black.copy(alpha = .55f), CircleShape).padding(horizontal = 10.dp, vertical = 5.dp)
            .semantics { contentDescription = "Photo ${pages.currentPage + 1} of ${photos.size}" }, color = Color.White, style = MaterialTheme.typography.labelMedium)
    }
    if (large) PhotoPages(listing.title, remember(photos) { photos.map { url -> PhotoItem(url, MarketPhotoCache.peek(url, LISTING_EDGE)) { loadPhoto(url, CHAT_FULLSCREEN_EDGE) } } }, pages.currentPage) { last -> large = false; scope.launch { pages.scrollToPage(last) } }
}

private const val LISTING_EDGE = 1280

@Composable private fun ListingPhoto(url: String, listing: Listing, open: () -> Unit) {
    val cached = MarketPhotoCache.peek(url, LISTING_EDGE)
    val photo by produceState<Bitmap?>(cached, url) {
        value = cached
        if (value == null) value = loadPhoto(url, LISTING_EDGE)
    }
    photo?.let { Image(remember(it) { it.asImageBitmap() }, listing.title, Modifier.fillMaxSize().clickable(onClickLabel = "Open photo in full size", onClick = open), contentScale = ContentScale.Crop) } ?: ListingPlaceholder(listing, Modifier.fillMaxSize())
}
