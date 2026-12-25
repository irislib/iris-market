package to.iris.market

import to.iris.market.core.publicKeyForSecret

/** Whoever pastes a whole key or link wants what it opens, not another button. What is typed or cut off stays in its field. */
internal object PastedText {
    private val signer = Regex("bunker://[0-9a-f]{64}\\?\\S*\\brelay=\\S+", RegexOption.IGNORE_CASE)
    private val link = Regex("[a-z][a-z0-9+.-]*://\\S+", RegexOption.IGNORE_CASE)
    private fun whole(before: String, after: String, form: Regex) = after.length - before.length > 8 && form.matches(after.trim())
    fun isKey(text: String) = text.trim().startsWith("nsec1", ignoreCase = true) && runCatching { publicKeyForSecret(text.trim()) }.isSuccess
    fun isSignerLink(before: String, after: String) = whole(before, after, signer)
    fun isInvitation(before: String, after: String) = whole(before, after, link)
}
