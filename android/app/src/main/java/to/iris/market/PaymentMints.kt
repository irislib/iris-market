package to.iris.market

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import to.iris.market.core.PaymentMint
import to.iris.market.core.checkPaymentMints
import to.iris.market.core.paymentMints

/**
 * The services that can hold people's money. They close now and then, so each one is asked whether it still
 * takes new money before a payment starts there.
 */
internal object PaymentMints {
    private const val TEST = "https://testnut.cashu.space"
    private var seen by mutableStateOf<Map<String, PaymentMint>>(emptyMap())
    private val offered by lazy { runCatching { paymentMints() }.getOrDefault(emptyList()) }
    /** A developer's own test service, only in development builds. */
    private val local: String? get() = if (BuildConfig.DEBUG) System.getenv("MARKET_ESCROW_TEST_MINT")?.takeIf { it.startsWith("http://127.0.0.1:") } else null

    val all: List<String> get() = listOfNotNull(local) + offered + TEST
    val closed: List<String> get() = all.filter(::isClosed)
    /** Where new money goes unless the person chooses something else. */
    val preferred: String get() = local ?: offered.firstOrNull { !isClosed(it) } ?: offered.firstOrNull() ?: TEST
    /** Something priced in test money is paid with test money. */
    val play: String get() = local ?: TEST
    fun isClosed(mint: String) = seen[mint]?.open == false
    /** Why no money can be added there now. */
    fun refusal(mint: String): String? = seen[mint]?.takeIf { !it.open }?.let { "You can’t add money here right now. " + it.notice.ifBlank { "Try again later." } }
    /** What people should know about the services that hold their money. */
    fun notices(mints: List<String>) = mints.mapNotNull { seen[it]?.notice }.filter(String::isNotBlank)

    suspend fun check(mints: List<String> = emptyList()) {
        val asked = ((if (local == null) offered else emptyList()) + mints).distinct().filter { it.startsWith("https://") && !isTestMint(it) }
        if (asked.isEmpty()) return
        val answers = withContext(Dispatchers.IO) { runCatching { checkPaymentMints(asked) }.getOrDefault(emptyList()) }
        seen = seen + answers.associateBy { it.url }
    }
}
