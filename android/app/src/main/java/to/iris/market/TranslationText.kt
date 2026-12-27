package to.iris.market

import java.util.Currency
import java.util.Locale

private val currencyCodes: Set<String> = buildSet {
    for (currency in Currency.getAvailableCurrencies()) add(currency.currencyCode.uppercase(Locale.ROOT))
    add("BTC")
    add("SAT")
    add("SATS")
}

/** Keep links, payment references, model numbers and paragraph boundaries verbatim. */
private val protectedTokens = Regex(
    """!?\[[^\]\n]*\]\(https?://[^\s)]+\)|(?:\w+://|www\.|(?:nostr|bitcoin|lightning|cashu):)\S+|\b(?:cashu[AB]|ln(?:bc|tb|bcrt)|(?:npub|nprofile|nevent|naddr|note|bc)1)[\w-]+|[\w.+-]+@[\w.-]+\.\w+|\b([A-Za-z]{3,4})\b(?=[ \t]+\d)|\b[\p{L}\d_-]*\d[\p{L}\d_.,:/-]*|[\r\n]+""",
    RegexOption.IGNORE_CASE
)

private fun isAsciiWordChar(c: Char): Boolean =
    c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9' || c == '_'

private fun isPlainAmount(text: String, start: Int, end: Int): Boolean {
    if (start >= end || text[start] !in '0'..'9') return false
    var prevSep = false
    for (i in start until end) {
        val c = text[i]
        if (c in '0'..'9') {
            prevSep = false
        } else if ((c == '.' || c == ',') && !prevSep) {
            prevSep = true
        } else {
            return false
        }
    }
    return !prevSep
}

private fun trailingCurrencyEnd(text: String, afterAmount: Int): Int? {
    var i = afterAmount
    val n = text.length
    while (i < n && (text[i] == ' ' || text[i] == '\t')) i++
    if (i == afterAmount) return null
    val wordStart = i
    while (i < n && (text[i] in 'a'..'z' || text[i] in 'A'..'Z')) i++
    val len = i - wordStart
    if (len !in 3..4) return null
    if (i < n && isAsciiWordChar(text[i])) return null
    val code = text.substring(wordStart, i).uppercase(Locale.ROOT)
    return if (code in currencyCodes) i else null
}

internal class TranslationText(val original: String) {
    private val pieces = mutableListOf<Pair<String, Boolean>>()

    init {
        fun prose(value: String) {
            val start = value.indexOfFirst { !it.isWhitespace() }
            if (start < 0 || value.none(Char::isLetter)) {
                pieces += value to false
                return
            }
            val end = value.indexOfLast { !it.isWhitespace() } + 1
            pieces += value.substring(0, start) to false
            pieces += value.substring(start, end) to true
            pieces += value.substring(end) to false
        }
        var proseStart = 0
        var searchFrom = 0
        while (searchFrom < original.length) {
            val match = protectedTokens.find(original, searchFrom) ?: break
            val prefixCode = match.groups[1]?.value
            if (prefixCode != null && prefixCode.uppercase(Locale.ROOT) !in currencyCodes) {
                searchFrom = match.range.last + 1
                continue
            }
            var tokenEnd = match.range.last + 1
            if (prefixCode == null && isPlainAmount(original, match.range.first, tokenEnd)) {
                trailingCurrencyEnd(original, tokenEnd)?.let { tokenEnd = it }
            }
            prose(original.substring(proseStart, match.range.first))
            pieces += original.substring(match.range.first, tokenEnd) to false
            proseStart = tokenEnd
            searchFrom = tokenEnd
        }
        prose(original.substring(proseStart))
    }

    val phrases = pieces.filter { it.second }.map { it.first }
    fun assemble(translations: Iterator<String>) =
        pieces.joinToString("") { (value, translate) -> if (translate) translations.next() else value }
}

internal fun languageScriptTag(locale: Locale) =
    if (locale.script.isEmpty()) locale.language else "${locale.language}-${locale.script}"

internal fun sameReadingLanguage(first: String, second: String): Boolean {
    val a = Locale.forLanguageTag(first)
    val b = Locale.forLanguageTag(second)
    return a.language == b.language && (a.script.isEmpty() || b.script.isEmpty() || a.script == b.script)
}

internal fun translationNeeded(source: String, target: String, languagesRead: Set<String>): Boolean {
    val language = Locale.forLanguageTag(source).language
    return language.isNotEmpty() && language != "und" && !sameReadingLanguage(source, target) &&
        languagesRead.none { sameReadingLanguage(source, it) }
}

internal fun readingLanguages(saved: Set<String>?, deviceTags: List<String>): Set<String> {
    if (saved != null) return saved.toSet()
    val deviceLanguages = deviceTags.map { languageScriptTag(Locale.forLanguageTag(it)) }.filter { it.isNotBlank() && it != "und" }.distinct()
    return deviceLanguages.drop(1).toSet()
}
