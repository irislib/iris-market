package to.iris.market

import to.iris.market.core.looksLikeRecoveryWords
import to.iris.market.core.publicKeyForSecret
import to.iris.market.core.readRecoveryWords

/** Whoever pastes a whole key or link wants what it opens, not another button. What is typed or cut off stays in its field. */
internal object PastedText {
    private val signer = Regex("bunker://[0-9a-f]{64}\\?\\S*\\brelay=\\S+", RegexOption.IGNORE_CASE)
    private val link = Regex("[a-z][a-z0-9+.-]*://\\S+", RegexOption.IGNORE_CASE)
    private val nsecCandidate = Regex("nsec1[02-9ac-hj-np-z]{58}", RegexOption.IGNORE_CASE)
    private fun whole(before: String, after: String, form: Regex) = after.length - before.length > 8 && form.matches(after.trim())
    fun looksLikeKey(text: String) = nsecCandidate.matches(text.trim())
    fun isKey(text: String) = looksLikeKey(text) && runCatching { publicKeyForSecret(text.trim()) }.isSuccess
    /** Twelve words that fit together, pasted at once. Somebody who types them presses Done. */
    fun isWords(before: String, after: String) = after.length - before.length > 20 && looksLikeRecoveryWords(after) && runCatching { readRecoveryWords(after) }.isSuccess
    /** A key stays hidden. Words are shown, so that a wrong one can be found. */
    fun hides(text: String) = text.trim().let { it.startsWith("nsec", ignoreCase = true) || it.length > 16 && it.all(Char::isLetterOrDigit) }
    fun isSignerLink(before: String, after: String) = whole(before, after, signer)
    fun isInvitation(before: String, after: String) = whole(before, after, link)
}
