package to.iris.market

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

class AndroidOptimizationsTest {
    @get:Rule val folder = TemporaryFolder()

    @Test fun secureRecordCacheHitsSkipsUnchangedWritesAndInvalidatesOnDiskChange() {
        val file = File(folder.root, "secrets.v1")
        val backing = mutableMapOf<String, String>()
        val reads = AtomicInteger(0)
        val writes = AtomicInteger(0)
        var failNextWrite = false
        val shared = HashMap<String, Pair<String, Map<String, String>>>()
        val lock = Any()

        fun makeStore() = SecureRecordCacheStore(
            baseFile = file,
            readBacking = {
                reads.incrementAndGet()
                HashMap(backing)
            },
            writeBacking = { next ->
                if (failNextWrite) throw IllegalStateException("disk full")
                writes.incrementAndGet()
                backing.clear()
                backing.putAll(next)
                file.writeText(next.entries.joinToString("\n") { "${it.key}=${it.value}" })
            },
            sharedCache = shared,
            lock = lock,
        )

        val storeA = makeStore()
        assertEquals("", storeA.get("identity"))
        assertFalse(storeA.contains("identity"))
        assertEquals(0, reads.get()) // missing file doesn't hit decrypt

        storeA.put("identity", "secret-1")
        assertEquals(1, writes.get())
        assertEquals("secret-1", storeA.get("identity"))
        assertTrue(storeA.contains("identity"))
        assertEquals(0, reads.get()) // served from warm cache

        // Identical write must skip encrypt & disk write.
        storeA.put("identity", "secret-1")
        assertEquals(1, writes.get())

        // A second instance pointing to the same file shares the warm cache.
        val storeB = makeStore()
        assertEquals("secret-1", storeB.get("identity"))
        assertEquals(0, reads.get())

        // Failed write must not corrupt the cached state.
        failNextWrite = true
        assertTrue(runCatching { storeA.put("identity", "corrupt") }.isFailure)
        failNextWrite = false
        assertEquals("secret-1", storeA.get("identity"))

        // External file replacement invalidates cache and triggers a fresh read.
        backing["identity"] = "external-value"
        val replacement = File(folder.root, "secrets.v1.new")
        replacement.writeText("identity=external-value-updated")
        assertTrue(replacement.renameTo(file))
        assertEquals("external-value", storeA.get("identity"))
        assertEquals(1, reads.get())

        // Deleting file externally returns empty state.
        assertTrue(file.delete())
        assertEquals("", storeA.get("identity"))

        // putAll batches multiple entries into a single write and skips when unchanged.
        val beforeBatch = writes.get()
        storeA.putAll(mapOf("a" to "1", "b" to "2", "c" to "3"))
        assertEquals(beforeBatch + 1, writes.get())
        assertEquals("1", storeA.get("a"))
        assertEquals("2", storeA.get("b"))
        assertEquals("3", storeA.get("c"))
        storeA.putAll(mapOf("a" to "1", "b" to "2"))
        assertEquals(beforeBatch + 1, writes.get())
    }

    @Test fun imageDownsamplingRoundsUpPowerOfTwoAndPreservesAspect() {
        // 1799x1799 for a small avatar must never decode at sample=1.
        assertEquals(16, computeInSampleSize(1799, 1799, 128))
        assertEquals(16, computeInSampleSize(1799, 1799, 192))
        assertEquals(4, computeInSampleSize(1799, 1799, 480))
        assertEquals(2, computeInSampleSize(1799, 1799, 900))
        assertEquals(1, computeInSampleSize(480, 360, 480))
        assertEquals(2, computeInSampleSize(4000, 3000, 2560))
        assertEquals(1, computeInSampleSize(0, 0, 128))

        assertEquals(128 to 64, computeTargetSize(1024, 512, 128))
        assertEquals(64 to 128, computeTargetSize(512, 1024, 128))
        assertEquals(300 to 200, computeTargetSize(300, 200, 480))
    }

    @Test fun boundedPhotoDiskCachePersistsAndEvictsOldestEntries() {
        val dir = folder.newFolder("photos")
        val cache = BoundedPhotoDiskCache(dir, maxBytes = 1000L, maxEntryBytes = 500)
        val a = ByteArray(400) { 1 }
        val b = ByteArray(400) { 2 }
        val c = ByteArray(400) { 3 }

        cache.put("https://example.org/a.jpg", a)
        File(dir, photoDiskKey("https://example.org/a.jpg")).setLastModified(1_000L)
        cache.put("https://example.org/b.jpg", b)
        File(dir, photoDiskKey("https://example.org/b.jpg")).setLastModified(2_000L)
        assertArrayEquals(a, cache.get("https://example.org/a.jpg"))
        // Restore older mtime on 'a' so eviction order is deterministic.
        File(dir, photoDiskKey("https://example.org/a.jpg")).setLastModified(1_000L)

        // Adding 'c' exceeds 1000 bytes -> evicts oldest ('a') to get <= 850 bytes.
        cache.put("https://example.org/c.jpg", c)
        assertNull(cache.get("https://example.org/a.jpg"))
        assertArrayEquals(b, cache.get("https://example.org/b.jpg"))
        assertArrayEquals(c, cache.get("https://example.org/c.jpg"))
        assertTrue(cache.totalBytes() <= 1000L)
    }

    @Test fun inFlightDeduplicatorDeduplicatesAndBoundsConcurrency() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val dedup = InFlightDeduplicator<String, String>(scope, maxConcurrent = 6)
            val loads = AtomicInteger(0)
            val entered = CompletableDeferred<Unit>()
            val gate = CompletableDeferred<Unit>()
            val jobs = (1..10).map {
                async(start = CoroutineStart.UNDISPATCHED) {
                    dedup.getOrLoad("same-key") {
                        loads.incrementAndGet()
                        entered.complete(Unit)
                        gate.await()
                        "ok"
                    }
                }
            }
            entered.await()
            gate.complete(Unit)
            val results = jobs.awaitAll()
            assertEquals(1, loads.get())
            assertTrue(results.all { it == "ok" })

            // Verify peak concurrency never exceeds 6 across 14 distinct keys without wall-clock sleeps.
            val active = AtomicInteger(0)
            val peak = AtomicInteger(0)
            val fullBatch = CompletableDeferred<Unit>()
            val releaseBatch = CompletableDeferred<Unit>()
            val many = (1..14).map { i ->
                async(start = CoroutineStart.UNDISPATCHED) {
                    dedup.getOrLoad("key-$i") {
                        val now = active.incrementAndGet()
                        peak.accumulateAndGet(now, ::maxOf)
                        if (now == 6) fullBatch.complete(Unit)
                        releaseBatch.await()
                        active.decrementAndGet()
                        "v-$i"
                    }
                }
            }
            withTimeout(5_000) { fullBatch.await() }
            assertEquals(6, peak.get())
            releaseBatch.complete(Unit)
            assertEquals(14, many.awaitAll().size)
            assertTrue("Expected peak <= 6, got ${peak.get()}", peak.get() <= 6)

            // Cancelling one waiter does not cancel a sibling sharing the same key.
            val sharedEntered = CompletableDeferred<Unit>()
            val sharedGate = CompletableDeferred<Unit>()
            val first = launch(start = CoroutineStart.UNDISPATCHED) {
                dedup.getOrLoad("shared-cancel") {
                    sharedEntered.complete(Unit)
                    sharedGate.await()
                    "survived"
                }
            }
            val second = async(start = CoroutineStart.UNDISPATCHED) {
                dedup.getOrLoad("shared-cancel") {
                    sharedGate.await()
                    "survived"
                }
            }
            withTimeout(5_000) { sharedEntered.await() }
            first.cancel()
            first.join()
            sharedGate.complete(Unit)
            assertEquals("survived", second.await())

            // Cancelling the last waiter cancels the underlying in-flight loader.
            val soloEntered = CompletableDeferred<Unit>()
            val soloCancelled = CompletableDeferred<Unit>()
            val soloGate = CompletableDeferred<Unit>()
            val solo = launch(start = CoroutineStart.UNDISPATCHED) {
                dedup.getOrLoad("solo-cancel") {
                    try {
                        soloEntered.complete(Unit)
                        soloGate.await()
                        "never"
                    } catch (e: CancellationException) {
                        soloCancelled.complete(Unit)
                        throw e
                    }
                }
            }
            withTimeout(5_000) { soloEntered.await() }
            solo.cancel()
            solo.join()
            withTimeout(5_000) { soloCancelled.await() }
        } finally {
            scope.cancel()
        }
    }

    @Test fun translationTextCurrencyCodesMatchHashSetParity() {
        val text = TranslationText("Pay USD 100 or 20 EUR or 100.50 sats or BTC 1 for 20 days and 20 EURs")
        assertEquals(listOf("Pay", "or", "or", "or", "for", "days and", "EURs"), text.phrases)
        assertEquals(
            "Maksa USD 100 tai 20 EUR tai 100.50 sats tai BTC 1 hintaan 20 paivaa ja 20 euroa",
            text.assemble(listOf("Maksa", "tai", "tai", "tai", "hintaan", "paivaa ja", "euroa").iterator()),
        )

        val withEmailAndUrl = TranslationText("Send 20 foo@bar.com and 30 www.example.com and 20 EUR/kg")
        assertEquals(listOf("Send", "and", "and", "/kg"), withEmailAndUrl.phrases)
    }

    @Test fun arrivalTickDelayGuardAndCadence() {
        assertNull(arrivalTickDelayMs(null, "in-transit", 1_000L))
        assertNull(arrivalTickDelayMs(0L, "in-transit", 1_000L))
        assertNull(arrivalTickDelayMs(2_000L, "requested", 1_000L))
        assertNull(arrivalTickDelayMs(2_000L, "delivered", 1_000L))
        assertNull(arrivalTickDelayMs(2_000L, "cancelled", 1_000L))
        assertNull(arrivalTickDelayMs(1_000L, "in-transit", 1_000L))
        assertNull(arrivalTickDelayMs(900L, "accepted", 1_000L))
        assertEquals(60_000L, arrivalTickDelayMs(5_000L, "accepted", 1_000L))
        assertEquals(15_000L, arrivalTickDelayMs(4_600L, "in-transit", 1_000L))
        assertEquals(15_000L, arrivalTickDelayMs(1_001L, "in-transit", 1_000L))
    }

    @Test fun translationLruMapAndRefCountedPoolEvictSafely() = runBlocking {
        val lru = BoundedLruMap<String, String>(2)
        lru.put("a", "1")
        lru.put("b", "2")
        assertEquals("1", lru.get("a")) // refreshes "a" so "b" is now eldest
        lru.put("c", "3")
        assertEquals("1", lru.get("a"))
        assertNull(lru.get("b"))
        assertEquals("3", lru.get("c"))

        val created = AtomicInteger(0)
        val closed = CopyOnWriteArrayList<String>()
        val pool = RefCountedLruPool<String, String>(
            maxEntries = 2,
            create = { key -> "$key#${created.incrementAndGet()}" },
            close = { closed.add(it) },
        )
        // Reuse hit does not recreate.
        assertEquals("en-de#1", pool.use("en-de") { it })
        assertEquals("en-de#1", pool.use("en-de") { it })
        assertEquals(1, created.get())
        assertTrue(closed.isEmpty())

        // Active entry evicted while in use must close ONLY after the active call finishes.
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val held = launch(Dispatchers.Default) {
            pool.use("en-de") {
                entered.complete(Unit)
                release.await()
            }
        }
        entered.await()
        pool.use("en-fr") { }
        pool.use("en-es") { } // evicts "en-de" while held
        assertFalse("Active translator closed prematurely", "en-de#1" in closed)
        release.complete(Unit)
        held.join()
        assertTrue("Evicted translator was not closed on release", "en-de#1" in closed)

        pool.clear()
        assertEquals(3, closed.size)
    }

    @Test fun qrYPlaneCopyHandlesAllStridesAndSinglePassDecodesRotatedQr() {
        val w = 4
        val h = 3
        val expected = ByteArray(w * h) { (it + 10).toByte() }

        // 1. Contiguous (pixelStride = 1, rowStride = width)
        val out1 = ByteArray(w * h)
        copyYPlane(ByteBuffer.wrap(expected), w, h, rowStride = w, pixelStride = 1, dest = out1)
        assertArrayEquals(expected, out1)

        // 2. Padded rowStride (pixelStride = 1, rowStride = width + 2)
        val padded = ByteArray((w + 2) * h)
        for (y in 0 until h) {
            System.arraycopy(expected, y * w, padded, y * (w + 2), w)
        }
        val out2 = ByteArray(w * h)
        copyYPlane(ByteBuffer.wrap(padded), w, h, rowStride = w + 2, pixelStride = 1, dest = out2)
        assertArrayEquals(expected, out2)

        // 3. Interleaved pixelStride = 2
        val interleaved = ByteArray(w * 2 * h)
        for (y in 0 until h) {
            for (x in 0 until w) {
                interleaved[y * (w * 2) + x * 2] = expected[y * w + x]
            }
        }
        val out3 = ByteArray(w * h)
        copyYPlane(ByteBuffer.wrap(interleaved), w, h, rowStride = w * 2, pixelStride = 2, dest = out3)
        assertArrayEquals(expected, out3)

        // 4. Single-pass QR decode works upright AND rotated 90 degrees.
        val payload = "cashuBtest1234567890"
        val matrix = QRCodeWriter().encode(payload, BarcodeFormat.QR_CODE, 160, 160)
        val side = matrix.width
        val upright = ByteArray(side * side) { i ->
            if (matrix[i % side, i / side]) 0 else 255.toByte()
        }
        val rotated90 = ByteArray(side * side) { i ->
            val x = i % side
            val y = i / side
            if (matrix[y, side - 1 - x]) 0 else 255.toByte()
        }
        val decoder = CameraQRDecoder()
        assertEquals(payload, decoder.decode(upright, side, side))
        assertEquals(payload, decoder.decode(rotated90, side, side))
    }

    @Test fun pastedTextPreFilterAndCachedListingRevisionWork() {
        assertFalse(PastedText.looksLikeKey("nsec1short"))
        assertFalse(PastedText.looksLikeKey("npub1" + "q".repeat(58)))
        assertTrue(PastedText.looksLikeKey("  nsec1" + "q".repeat(58) + "\n"))

        val withEvent = Listing("a:1", "a", "Bike", "Good", "offer", "10", "EUR", "", "Other", null, false, false, "active", "sent", null, null, eventId = "ev123")
        assertEquals("ev123", withEvent.localSearchRevision)

        val withoutEvent = withEvent.copy(eventId = "")
        val first = withoutEvent.localSearchRevision
        val second = withoutEvent.localSearchRevision
        assertSame(first, second)
        assertTrue(first.startsWith("a:1|0|"))
    }

    @Test fun updateFlowRunsServiceCreationAndInstallerOnBackgroundThread() {
        val events = mutableListOf<String>()
        val apkFile = folder.newFile("update.apk")
        val fakeService = object : UpdateService {
            override fun check() = UpdateResult(true, "2.0", null, true)
            override fun download(directory: File) = UpdateResult(true, "2.0", apkFile.path, true)
            override fun progress() = UpdateProgress("downloading", 100, 200)
        }
        var onBackground = false
        val flow = UpdateFlow(UpdatePlatform(
            version = "1.0",
            service = {
                events.add("service:bg=$onBackground")
                fakeService
            },
            downloads = { folder.root },
            installBlocker = { null },
            mayInstall = { true },
            openInstaller = { events.add("openInstaller:bg=$onBackground") },
            pending = { null },
            setPending = {},
            describe = { it.message ?: "err" },
            background = { work ->
                onBackground = true
                try { work() } finally { onBackground = false }
            },
            main = { work ->
                val prev = onBackground
                onBackground = false
                try { work() } finally { onBackground = prev }
            },
            poll = { { } },
        )) {}

        flow.check()
        flow.install()
        assertTrue("service() must run on background thread: $events", "service:bg=true" in events)
        assertTrue("openInstaller() must run on background thread: $events", "openInstaller:bg=true" in events)
    }
}
