package to.iris.market

import java.text.NumberFormat
import java.util.Currency
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.log10
import kotlin.math.pow

/** One way to write every price, however small. The ledger itself stays in exact sats. */
internal object MarketMoney {
    private val sats = setOf("SAT", "SATS")
    private val testSats = setOf("TESTSAT", "TESTSATS")
    /** Prices already written in the unit that is paid. */
    fun inSats(currency: String): Boolean = currency.uppercase() in sats + testSats
    fun amount(value: Double, currency: String): String {
        val code = currency.uppercase()
        if (code == "BTC" || inSats(code)) {
            val text = NumberFormat.getNumberInstance().apply { maximumFractionDigits = if (code == "BTC") 8 else 0 }.format(value)
            return text + if (code == "BTC") " BTC" else if (code in testSats) " test sats" else " sats"
        }
        return runCatching {
            val unit = Currency.getInstance(code)
            val digits = unit.defaultFractionDigits.coerceAtLeast(0)
            NumberFormat.getCurrencyInstance().apply {
                this.currency = unit
                // Two digits that mean something, as on the web.
                maximumFractionDigits = if (value != 0.0 && (abs(value) < 0.01 || abs(value) < 10.0.pow(-digits) / 2)) minOf(8, ceil(-log10(abs(value))).toInt() + 1) else digits
                minimumFractionDigits = digits
            }.format(value)
        }.getOrDefault("$value $code")
    }
    fun whole(value: Long, test: Boolean = false): String = amount(value.toDouble(), if (test) "TESTSATS" else "SATS")
    /** An amount of sats in the person's own currency, when today's rate for it is known. */
    fun display(value: Long, currency: String, testOnly: Boolean, rate: PriceDisplay?): String {
        if (testOnly) return whole(value, test = true)
        val code = currency.uppercase()
        if (code in sats) return whole(value)
        val converted = when {
            code == "BTC" -> value / 100_000_000.0
            value == 0L -> 0.0
            rate == null || !rate.amount.isFinite() || rate.amount <= 0 || rate.currency.uppercase() != code -> return whole(value)
            else -> value * rate.amount
        }
        if (!converted.isFinite()) return whole(value)
        return amount(converted, code) + if (rate?.stale == true && value > 0 && code != "BTC") " · older rate" else ""
    }
}
