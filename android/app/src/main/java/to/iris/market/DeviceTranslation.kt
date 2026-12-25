package to.iris.market

import android.content.Context
import android.icu.util.ULocale
import android.os.Build
import android.os.SystemClock
import android.view.textclassifier.TextClassificationManager
import android.view.textclassifier.TextLanguage
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.util.Locale

/** Thread-safe bounded LRU cache supporting small string/list entries. */
internal class BoundedLruMap<K : Any, V>(private val maxEntries: Int) {
    private val map = object : LinkedHashMap<K, V>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<K, V>?): Boolean = size > maxEntries
    }

    @Synchronized fun get(key: K): V? = map[key]
    @Synchronized fun put(key: K, value: V) { map[key] = value }
    @Synchronized fun clear() { map.clear() }
    @Synchronized fun size(): Int = map.size
}

/** Android's likely-subtag data resolves regional script conventions, e.g. zh-TW → zh-Hant. */
internal fun translationTag(locale: ULocale): String =
    languageScriptTag(ULocale.addLikelySubtags(locale).toLocale())

private fun preferredDeviceTag(locale: Locale): String {
    if (locale.script.isNotBlank()) return languageScriptTag(locale)
    val base = ULocale(locale.language)
    val resolved = translationTag(ULocale.forLocale(locale))
    return if (resolved == translationTag(base)) locale.language else resolved
}

/** Stores only reader preferences. Source text and results belong to their Compose view. */
internal class TranslationPreferences(context: Context) {
    private val prefs = context.getSharedPreferences("market-translation", Context.MODE_PRIVATE)
    var automatic by mutableStateOf(prefs.getBoolean("automatic", false))
        private set
    var target by mutableStateOf(prefs.getString("target", "").orEmpty())
        private set
    var languagesRead by mutableStateOf(readingLanguages(prefs.getStringSet("read", null), context.resources.configuration.locales.let { locales ->
        (0 until locales.size()).map { preferredDeviceTag(locales[it]) }
    }))
        private set

    fun changeAutomatic(value: Boolean) { automatic = value; prefs.edit().putBoolean("automatic", value).apply() }
    fun changeTarget(value: String) { target = value; prefs.edit().putString("target", value).apply() }
    fun changeRead(value: Set<String>) { languagesRead = value; prefs.edit().putStringSet("read", value).apply() }
}

internal val LocalReader = staticCompositionLocalOf<TranslationPreferences?> { null }
internal data class ReaderLanguagePair(val source: String, val target: String, val installed: Boolean)

internal class DeviceTranslation(private val context: Context) {
    private val classifier = context.getSystemService(TextClassificationManager::class.java)?.textClassifier
    private val system = if (Build.VERSION.SDK_INT >= 31) SystemTranslation(context) else null
    private val google = GoogleDeviceTranslation()
    private val refreshMutex = Mutex()
    private val idCache = BoundedLruMap<String, String>(256)
    private val translationCache = BoundedLruMap<String, List<String>>(128)
    @Volatile private var lastRefreshElapsedMs = 0L
    @Volatile private var pendingSettingsReturn = false
    private var byLanguage by mutableStateOf(emptyMap<Pair<String, String>, ReaderLanguagePair>())
    val pairs get() = byLanguage.values
    var targets by mutableStateOf(emptySet<String>())
        private set
    var scriptVariants by mutableStateOf(emptyList<String>())
        private set
    var usesGoogle by mutableStateOf(false)
        private set
    private val downloads = mutableStateMapOf<String, String>()

    suspend fun refreshIfDue(minIntervalMs: Long = 60_000L) {
        val now = SystemClock.elapsedRealtime()
        if (!pendingSettingsReturn && lastRefreshElapsedMs > 0L && now - lastRefreshElapsedMs < minIntervalMs) return
        refresh()
    }

    suspend fun refresh() = refreshMutex.withLock {
        pendingSettingsReturn = false
        val systemPairs = withContext(Dispatchers.IO) {
            if (Build.VERSION.SDK_INT >= 31) try { system?.refresh().orEmpty() } catch (_: Exception) { emptyList() }
            else emptyList()
        }
        val available = if (systemPairs.isEmpty()) google.pairs() else systemPairs
        val computed = withContext(Dispatchers.Default) {
            val map = available.associateBy { it.source to it.target }
            val targetSet = available.mapTo(HashSet()) { it.target }
            val variants = available.flatMap { listOf(it.source, it.target) }.distinct()
                .groupBy { Locale.forLanguageTag(it).language }.values.filter { it.size > 1 }.flatten()
            Triple(map, targetSet, variants)
        }
        usesGoogle = systemPairs.isEmpty()
        byLanguage = computed.first
        targets = computed.second
        scriptVariants = computed.third
        lastRefreshElapsedMs = SystemClock.elapsedRealtime()
    }

    fun close() {
        google.closeAll()
    }

    fun pair(source: String, target: String) = byLanguage[source to target]
    fun downloadStatus(pair: ReaderLanguagePair) = downloads[pair.source + "/" + pair.target]

    fun prepare(pair: ReaderLanguagePair, scope: CoroutineScope) {
        val key = pair.source + "/" + pair.target
        if (!usesGoogle) {
            val opened = Build.VERSION.SDK_INT >= 31 && runCatching { system?.openLanguageSettings() == true }.getOrDefault(false)
            if (opened) pendingSettingsReturn = true
            else downloads[key] = "Install this language pair in your device’s translation settings."
            return
        }
        if (downloads[key] == "Downloading languages…") return
        downloads[key] = "Downloading languages…"
        scope.launch {
            try {
                google.download(pair)
                refresh()
                downloads.remove(key)
            } catch (cancelled: CancellationException) {
                downloads.remove(key)
                throw cancelled
            } catch (_: Exception) {
                downloads[key] = "Language download failed. Try again."
            }
        }
    }

    suspend fun identify(sample: String): String? = withContext(Dispatchers.IO) {
        val bounded = sample.take(2048)
        idCache.get(bounded)?.let { cached -> return@withContext cached.ifEmpty { null } }
        if (bounded.count(Char::isLetter) < 4) {
            idCache.put(bounded, "")
            return@withContext null
        }
        val result = classifier?.detectLanguage(TextLanguage.Request.Builder(bounded).build()) ?: return@withContext null
        val detected = if (result.localeHypothesisCount == 0) null else {
            val best = result.getLocale(0)
            translationTag(best).takeIf { result.getConfidenceScore(best) >= 0.8f }
        }
        idCache.put(bounded, detected.orEmpty())
        detected
    }

    suspend fun translate(pair: ReaderLanguagePair, fields: List<TranslationText>): List<String>? {
        if (!pair.installed) return null
        val cacheKey = buildString {
            append(pair.source).append('|').append(pair.target)
            for (field in fields) append('\u0000').append(field.original)
        }
        translationCache.get(cacheKey)?.let { return it }
        val phrases = fields.flatMap { it.phrases }
        if (phrases.isEmpty()) return null
        val values = if (usesGoogle) google.translate(pair, phrases)
            else if (Build.VERSION.SDK_INT >= 31) system?.translate(pair, phrases) else null
        if (values == null || values.size != phrases.size || values.any(String::isBlank)) return null
        val result = values.iterator()
        return fields.map { it.assemble(result) }.also { translationCache.put(cacheKey, it) }
    }
}

internal val LocalDeviceTranslation = staticCompositionLocalOf<DeviceTranslation?> { null }
private val LocalTranslationScope = staticCompositionLocalOf<CoroutineScope?> { null }

@Composable internal fun TranslationHost(content: @Composable () -> Unit) {
    val context = LocalContext.current.applicationContext
    val prefs = remember(context) { TranslationPreferences(context) }
    val engine = remember(context) { DeviceTranslation(context) }
    val scope = rememberCoroutineScope()
    var resumeCount by remember { mutableIntStateOf(0) }
    DisposableEffect(engine) { onDispose { engine.close() } }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { resumeCount++ }
    LaunchedEffect(engine, resumeCount) { engine.refreshIfDue() }
    CompositionLocalProvider(LocalReader provides prefs, LocalDeviceTranslation provides engine, LocalTranslationScope provides scope, content = content)
}

@Composable internal fun translationTarget(): Locale {
    val default = LocalConfiguration.current.locales[0]
    return LocalReader.current?.target?.takeIf(String::isNotBlank)?.let(Locale::forLanguageTag) ?: default
}

internal data class ReadingTranslation(
    val text: List<String>,
    val action: String? = null,
    val status: String? = null,
    val googleAttribution: Boolean = false,
    val activate: () -> Unit = {}
)

@Composable internal fun rememberTranslation(fields: List<String>, sample: String = fields.joinToString("\n")): ReadingTranslation {
    val prefs = LocalReader.current
    val engine = LocalDeviceTranslation.current
    val target = translationTarget()
    val targetTag = remember(target) { translationTag(ULocale.forLocale(target)) }
    if (prefs == null || engine == null || targetTag !in engine.targets) {
        return ReadingTranslation(fields)
    }
    return key(fields, sample, target, prefs.languagesRead, prefs.automatic) {
        rememberSupportedTranslation(fields, sample, engine, prefs, targetTag)
    }
}

@Composable private fun rememberSupportedTranslation(
    fields: List<String>, sample: String, engine: DeviceTranslation,
    prefs: TranslationPreferences, targetTag: String
): ReadingTranslation {
    var parts by remember { mutableStateOf<List<TranslationText>?>(null) }
    var source by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(engine) {
        val (parsed, samplePhrases) = withContext(Dispatchers.IO) {
            val textParts = fields.map(::TranslationText)
            val cleaned = if (textParts.any { it.phrases.isNotEmpty() }) TranslationText(sample.take(4096)).phrases.joinToString(" ") else ""
            textParts to cleaned
        }
        parts = parsed
        if (samplePhrases.isNotEmpty()) {
            source = try { engine.identify(samplePhrases) }
            catch (e: CancellationException) { throw e } catch (_: Exception) { null }
        }
    }
    val from = source ?: return ReadingTranslation(fields)
    if (!translationNeeded(from, targetTag, prefs.languagesRead)) return ReadingTranslation(fields)
    val pair = engine.pair(from, targetTag) ?: return ReadingTranslation(fields)
    val sourceName = remember(from) { Locale.forLanguageTag(from).displayLanguage }
    val manualAction = if (engine.usesGoogle) "Translate with Google" else "Translate from $sourceName"
    var show by remember { mutableStateOf(prefs.automatic) }
    if (!pair.installed) {
        val scope = LocalTranslationScope.current ?: return ReadingTranslation(fields)
        val downloadStatus = engine.downloadStatus(pair)
        val action = if (downloadStatus == "Downloading languages…") null
            else if (engine.usesGoogle) "Download languages to translate" else manualAction
        return ReadingTranslation(fields, action, downloadStatus) {
            show = true
            engine.prepare(pair, scope)
        }
    }
    var result by remember { mutableStateOf<List<String>?>(null) }
    var status by remember { mutableStateOf<String?>(null) }
    val readyParts = parts
    LaunchedEffect(show, pair, readyParts) {
        if (show && result == null && readyParts != null) {
            status = "Translating…"
            result = try { engine.translate(pair, readyParts) }
            catch (e: CancellationException) { throw e } catch (_: Exception) { null }
            status = if (result == null) "Translation unavailable." else null
            if (result == null) show = false
        }
    }
    return ReadingTranslation(
        if (show) result ?: fields else fields,
        if (show) "Show original" else manualAction, status,
        googleAttribution = show && result != null && engine.usesGoogle
    ) { status = null; show = !show }
}
