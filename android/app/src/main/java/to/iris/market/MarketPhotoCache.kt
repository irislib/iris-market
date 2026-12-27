package to.iris.market

import android.app.ActivityManager
import android.app.Application
import android.content.ComponentCallbacks2
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.util.LruCache
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** As large as the photos people can add to a listing. */
internal const val PHOTO_MAX_BYTES = 8 * 1024 * 1024
private const val DISK_CACHE_BYTES = 64L * 1024 * 1024
private const val DISK_TOUCH_INTERVAL_MS = 60_000L

/** Power-of-2 sample size rounded UP so the decoded max edge never exceeds [targetEdge]. */
internal fun computeInSampleSize(srcWidth: Int, srcHeight: Int, targetEdge: Int): Int {
    if (srcWidth <= 0 || srcHeight <= 0 || targetEdge <= 0) return 1
    val maxDim = maxOf(srcWidth, srcHeight)
    var sample = 1
    while (maxDim / sample > targetEdge) {
        sample *= 2
    }
    return sample
}

/** Exact aspect-preserving target dimensions bounded by [targetEdge] on the longer side. */
internal fun computeTargetSize(srcWidth: Int, srcHeight: Int, targetEdge: Int): Pair<Int, Int> {
    if (srcWidth <= 0 || srcHeight <= 0 || targetEdge <= 0) return srcWidth to srcHeight
    val maxDim = maxOf(srcWidth, srcHeight)
    if (maxDim <= targetEdge) return srcWidth to srcHeight
    val scale = targetEdge.toDouble() / maxDim.toDouble()
    return maxOf(1, (srcWidth * scale).toInt()) to maxOf(1, (srcHeight * scale).toInt())
}

internal fun photoDiskKey(source: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(source.toByteArray(Charsets.UTF_8))
    return buildString(digest.size * 2) {
        for (b in digest) {
            val v = b.toInt() and 0xff
            append(HEX_CHARS[v ushr 4])
            append(HEX_CHARS[v and 0x0f])
        }
    }
}

private val HEX_CHARS = "0123456789abcdef".toCharArray()

/** Bounded LRU-by-mtime disk cache for public listing and avatar photo bytes. */
internal class BoundedPhotoDiskCache(
    private val dir: File,
    private val maxBytes: Long = DISK_CACHE_BYTES,
    private val maxEntryBytes: Int = PHOTO_MAX_BYTES,
) {
    private val lock = Any()
    private val tempCounter = AtomicLong(0)
    private var initialized = false
    private var knownBytes = 0L

    private fun ensureIndexLocked() {
        if (initialized) return
        if (!dir.exists()) dir.mkdirs()
        var total = 0L
        dir.listFiles()?.forEach { file ->
            if (file.name.endsWith(".tmp")) {
                file.delete()
            } else if (file.isFile) {
                total += file.length()
            }
        }
        knownBytes = total
        initialized = true
    }

    fun get(source: String): ByteArray? {
        val file = File(dir, photoDiskKey(source))
        val bytes = runCatching {
            if (!file.isFile) return null
            val len = file.length()
            if (len <= 0L || len > maxEntryBytes) return null
            file.readBytes()
        }.getOrNull() ?: return null
        val now = System.currentTimeMillis()
        if (now - file.lastModified() >= DISK_TOUCH_INTERVAL_MS) {
            file.setLastModified(now)
        }
        return bytes
    }

    fun put(source: String, bytes: ByteArray) {
        if (bytes.isEmpty() || bytes.size > maxEntryBytes || bytes.size.toLong() > maxBytes) return
        val key = photoDiskKey(source)
        synchronized(lock) {
            ensureIndexLocked()
            val target = File(dir, key)
            val previousSize = if (target.isFile) target.length() else 0L
            val temp = File(dir, "$key.${tempCounter.incrementAndGet()}.tmp")
            val written = runCatching {
                if (!dir.exists()) dir.mkdirs()
                temp.writeBytes(bytes)
                if (!temp.renameTo(target)) {
                    temp.copyTo(target, overwrite = true)
                    temp.delete()
                }
                true
            }.getOrElse {
                temp.delete()
                false
            }
            if (!written) return
            knownBytes = (knownBytes - previousSize + bytes.size).coerceAtLeast(0L)
            if (knownBytes > maxBytes) {
                trimLocked()
            }
        }
    }

    private fun trimLocked() {
        val files = dir.listFiles()?.filter { it.isFile && !it.name.endsWith(".tmp") } ?: return
        var total = files.sumOf { it.length() }
        if (total <= maxBytes) {
            knownBytes = total
            return
        }
        val goal = (maxBytes * 85L) / 100L
        val ordered = files.sortedBy { it.lastModified() }
        for (file in ordered) {
            if (total <= goal) break
            val size = file.length()
            if (file.delete()) {
                total -= size
            }
        }
        knownBytes = total.coerceAtLeast(0L)
    }

    fun totalBytes(): Long = synchronized(lock) {
        ensureIndexLocked()
        dir.listFiles()?.filter { it.isFile && !it.name.endsWith(".tmp") }?.sumOf { it.length() } ?: 0L
    }
}

/** Deduplicates concurrent loads for the same key, bounds concurrency, and cancels work once all waiters leave. */
internal class InFlightDeduplicator<K : Any, V>(
    private val scope: CoroutineScope,
    maxConcurrent: Int = 6,
) {
    private class Entry<V>(
        val deferred: Deferred<V>,
        var waiters: Int = 1,
    )

    private val semaphore = if (maxConcurrent > 0) Semaphore(maxConcurrent) else null
    private val lock = Any()
    private val entries = HashMap<K, Entry<V>>()

    suspend fun getOrLoad(key: K, loader: suspend () -> V): V {
        currentCoroutineContext().ensureActive()
        var started = false
        val entry: Entry<V> = synchronized(lock) {
            val existing = entries[key]
            if (existing != null && !existing.deferred.isCancelled) {
                existing.waiters++
                existing
            } else {
                val created = scope.async(start = CoroutineStart.LAZY) {
                    if (semaphore != null) semaphore.withPermit { loader() } else loader()
                }
                val next = Entry(created, waiters = 1)
                entries[key] = next
                started = true
                next
            }
        }
        if (started) {
            entry.deferred.invokeOnCompletion {
                synchronized(lock) {
                    if (entries[key] === entry) entries.remove(key)
                }
            }
            entry.deferred.start()
        }
        try {
            return entry.deferred.await()
        } finally {
            var cancelDeferred: Deferred<V>? = null
            synchronized(lock) {
                entry.waiters--
                if (entry.waiters == 0 && !entry.deferred.isCompleted) {
                    if (entries[key] === entry) entries.remove(key)
                    cancelDeferred = entry.deferred
                }
            }
            cancelDeferred?.cancel()
        }
    }
}

internal object MarketPhotoCache {
    private val initialized = AtomicBoolean(false)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val decodeDedup = InFlightDeduplicator<String, Bitmap?>(scope, maxConcurrent = 6)
    private val fetchDedup = InFlightDeduplicator<String, ByteArray?>(scope, maxConcurrent = 0)
    @Volatile private var memoryCache: LruCache<String, Bitmap>? = null
    @Volatile private var diskCache: BoundedPhotoDiskCache? = null

    fun init(application: Application) {
        if (!initialized.compareAndSet(false, true)) return
        val am = application.getSystemService(ActivityManager::class.java)
        val memClassMiB = (am?.memoryClass ?: 128).coerceIn(64, 512)
        val maxKiB = (memClassMiB * 1024 * 12 / 100).coerceIn(8 * 1024, 64 * 1024)
        memoryCache = object : LruCache<String, Bitmap>(maxKiB) {
            override fun sizeOf(key: String, value: Bitmap): Int = maxOf(1, value.allocationByteCount / 1024)
        }
        diskCache = BoundedPhotoDiskCache(File(application.cacheDir, "photos"), DISK_CACHE_BYTES)
        application.registerComponentCallbacks(object : ComponentCallbacks2 {
            override fun onTrimMemory(level: Int) { trimMemory(level) }
            override fun onConfigurationChanged(newConfig: Configuration) {}
            @Deprecated("Deprecated in Java")
            override fun onLowMemory() { memoryCache?.evictAll() }
        })
    }

    @Suppress("DEPRECATION")
    internal fun trimMemory(level: Int) {
        val cache = memoryCache ?: return
        when {
            level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND ||
                level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL -> cache.evictAll()
            level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW ||
                level == ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN -> cache.trimToSize(cache.maxSize() / 2)
        }
    }

    fun peek(source: String, edge: Int): Bitmap? = memoryCache?.get("$edge|$source")

    suspend fun load(source: String, edge: Int = 900): Bitmap? {
        val targetEdge = edge.coerceAtLeast(32)
        val key = "$targetEdge|$source"
        memoryCache?.get(key)?.let { return it }
        val url = runCatching { URI(source).toURL() }.getOrNull() ?: return null
        // The demo on this computer has its own photos.
        if (url.protocol != "https" && !(BuildConfig.DEBUG && url.host == "127.0.0.1")) return null
        return try {
            decodeDedup.getOrLoad(key) {
                memoryCache?.get(key)?.let { return@getOrLoad it }
                currentCoroutineContext().ensureActive()
                val bytes = diskCache?.get(source)
                    ?: fetchDedup.getOrLoad(source) {
                        val ctx = currentCoroutineContext()
                        fetchBytes(url) { !ctx.isActive }?.also { diskCache?.put(source, it) }
                    }
                    ?: return@getOrLoad null
                currentCoroutineContext().ensureActive()
                decodeScaledBitmap(bytes, targetEdge)?.also { bitmap ->
                    memoryCache?.put(key, bitmap)
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        } catch (_: OutOfMemoryError) {
            memoryCache?.evictAll()
            null
        }
    }

    private fun fetchBytes(url: java.net.URL, isCancelled: () -> Boolean = { false }): ByteArray? = runCatching {
        if (isCancelled()) return null
        val c = url.openConnection() as HttpURLConnection
        c.connectTimeout = 6_000
        c.readTimeout = 6_000
        c.instanceFollowRedirects = false
        try {
            if (isCancelled() || c.responseCode != 200 || c.contentLengthLong > PHOTO_MAX_BYTES) return null
            c.inputStream.use { input ->
                val initial = c.contentLength.takeIf { it in 1..PHOTO_MAX_BYTES } ?: 16_384
                val out = ByteArrayOutputStream(initial)
                val chunk = ByteArray(16_384)
                while (true) {
                    if (isCancelled()) return null
                    val count = input.read(chunk)
                    if (count < 0) break
                    if (out.size() + count > PHOTO_MAX_BYTES) return null
                    out.write(chunk, 0, count)
                }
                out.toByteArray()
            }
        } finally {
            c.disconnect()
        }
    }.getOrNull()

    private fun decodeScaledBitmap(bytes: ByteArray, edge: Int): Bitmap? {
        val decoded = runCatching {
            val source = ImageDecoder.createSource(ByteBuffer.wrap(bytes))
            ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                val (w, h) = computeTargetSize(info.size.width, info.size.height, edge)
                if (w < info.size.width || h < info.size.height) {
                    decoder.setTargetSize(w, h)
                }
            }
        }.getOrNull()
        if (decoded != null) return decoded
        return runCatching {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            val sample = computeInSampleSize(bounds.outWidth, bounds.outHeight, edge)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
        }.getOrNull()
    }
}
