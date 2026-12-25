package to.iris.market

import android.icu.util.ULocale
import com.google.android.gms.tasks.Task
import com.google.mlkit.common.model.DownloadConditions
import com.google.mlkit.common.model.RemoteModelManager
import com.google.mlkit.nl.translate.TranslateLanguage
import com.google.mlkit.nl.translate.TranslateRemoteModel
import com.google.mlkit.nl.translate.Translation
import com.google.mlkit.nl.translate.Translator
import com.google.mlkit.nl.translate.TranslatorOptions
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Bounded LRU pool for closeable resources that defers closing evicted entries until active users finish.
 */
internal class RefCountedLruPool<K : Any, V>(
    private val maxEntries: Int,
    private val create: (K) -> V,
    private val close: (V) -> Unit,
) {
    private class Entry<V>(val value: V, var active: Int = 0, var retired: Boolean = false)

    private val lock = Any()
    private val entries = LinkedHashMap<K, Entry<V>>(maxEntries + 1, 0.75f, true)

    suspend fun <R> use(key: K, block: suspend (V) -> R): R {
        var toCloseOnAcquire: V? = null
        val entry = synchronized(lock) {
            val existing = entries[key]
            if (existing != null) {
                existing.active++
                existing
            } else {
                val created = Entry(create(key), active = 1)
                entries[key] = created
                if (entries.size > maxEntries) {
                    val iterator = entries.entries.iterator()
                    if (iterator.hasNext()) {
                        val eldest = iterator.next().value
                        iterator.remove()
                        eldest.retired = true
                        if (eldest.active == 0) toCloseOnAcquire = eldest.value
                    }
                }
                created
            }
        }
        toCloseOnAcquire?.let { runCatching { close(it) } }
        return try {
            block(entry.value)
        } finally {
            var toCloseOnRelease: V? = null
            synchronized(lock) {
                entry.active--
                if (entry.retired && entry.active == 0) {
                    toCloseOnRelease = entry.value
                }
            }
            toCloseOnRelease?.let { runCatching { close(it) } }
        }
    }

    fun clear() {
        val toClose = mutableListOf<V>()
        synchronized(lock) {
            for (entry in entries.values) {
                entry.retired = true
                if (entry.active == 0) toClose.add(entry.value)
            }
            entries.clear()
        }
        for (value in toClose) runCatching { close(value) }
    }
}

/** ML Kit performs inference on the device. Only a reader's explicit download action requests models. */
internal class GoogleDeviceTranslation {
    private val languages: Map<String, String> by lazy(LazyThreadSafetyMode.PUBLICATION) {
        TranslateLanguage.getAllLanguages().associateBy { translationTag(ULocale.forLanguageTag(it)) }
    }

    private val translatorPool = RefCountedLruPool<Pair<String, String>, Translator>(
        maxEntries = 4,
        create = { (source, target) ->
            Translation.getClient(
                TranslatorOptions.Builder()
                    .setSourceLanguage(languages.getValue(source))
                    .setTargetLanguage(languages.getValue(target))
                    .build()
            )
        },
        close = { it.close() },
    )

    suspend fun pairs(): List<ReaderLanguagePair> = withContext(Dispatchers.Default) {
        val models = try {
            RemoteModelManager.getInstance().getDownloadedModels(TranslateRemoteModel::class.java).resultAsync()
                .map { it.language }.toSet()
        } catch (cancelled: CancellationException) { throw cancelled }
        catch (_: Exception) { emptySet() }
        // ML Kit uses English as its pivot; only non-English languages have downloadable models.
        val installed = models + TranslateLanguage.ENGLISH
        val all = languages
        buildList(all.size * (all.size - 1)) {
            for ((source, sourceCode) in all) {
                val sourceInstalled = sourceCode in installed
                for ((target, targetCode) in all) {
                    if (target != source) {
                        add(ReaderLanguagePair(source, target, sourceInstalled && targetCode in installed))
                    }
                }
            }
        }
    }

    suspend fun download(pair: ReaderLanguagePair) {
        translatorPool.use(pair.source to pair.target) { translator ->
            translator.downloadModelIfNeeded(DownloadConditions.Builder().build()).resultAsync()
        }
    }

    suspend fun translate(pair: ReaderLanguagePair, phrases: List<String>): List<String> =
        translatorPool.use(pair.source to pair.target) { translator ->
            phrases.map { translator.translate(it).resultAsync() }
        }

    fun closeAll() {
        translatorPool.clear()
    }

    private suspend fun <T> Task<T>.resultAsync(): T = suspendCancellableCoroutine { continuation ->
        addOnCompleteListener { task ->
            if (task.isSuccessful) continuation.resume(task.result)
            else continuation.resumeWithException(task.exception ?: CancellationException("Model task cancelled"))
        }
    }
}
