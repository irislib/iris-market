package to.iris.market

import java.text.NumberFormat
import java.util.Currency
import java.util.Locale
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.log10
import kotlin.math.pow

/** One way to write every price, however small. The ledger itself stays in exact sats. */
internal object MarketMoney {
    private val sats = setOf("SAT", "SATS")
    private val testSats = setOf("TESTSAT", "TESTSATS")
    private val allSats = sats + testSats

    private val numberFormat = object : ThreadLocal<Pair<Locale, NumberFormat>>() {}
    private val integerFormat = object : ThreadLocal<Pair<Locale, NumberFormat>>() {}
    private val currencyFormat = object : ThreadLocal<Pair<Locale, NumberFormat>>() {}

    private fun localNumberFormat(): NumberFormat {
        val locale = Locale.getDefault()
        val cached = numberFormat.get()
        if (cached != null && cached.first == locale) return cached.second
        return NumberFormat.getNumberInstance(locale).also { numberFormat.set(locale to it) }
    }

    private fun localIntegerFormat(): NumberFormat {
        val locale = Locale.getDefault()
        val cached = integerFormat.get()
        if (cached != null && cached.first == locale) return cached.second
        return NumberFormat.getIntegerInstance(locale).also { integerFormat.set(locale to it) }
    }

    private fun localCurrencyFormat(): NumberFormat {
        val locale = Locale.getDefault()
        val cached = currencyFormat.get()
        if (cached != null && cached.first == locale) return cached.second
        return NumberFormat.getCurrencyInstance(locale).also { currencyFormat.set(locale to it) }
    }

    fun integer(value: Long): String = localIntegerFormat().format(value)
    fun decimal(value: Double, maxFractionDigits: Int = 2): String = localNumberFormat().run {
        maximumFractionDigits = maxFractionDigits
        minimumFractionDigits = 0
        format(value)
    }

    /** Prices already written in the unit that is paid. */
    fun inSats(currency: String): Boolean = currency.uppercase() in allSats
    private fun satsLabel(one: Boolean, test: Boolean) = (if (test) " test sat" else " sat") + if (one) "" else "s"
    fun amount(value: Double, currency: String): String {
        val code = currency.uppercase()
        if (code == "BTC" || inSats(code)) {
            val text = decimal(value, if (code == "BTC") 8 else 0)
            return text + if (code == "BTC") " BTC" else satsLabel(value == 1.0, code in testSats)
        }
        return runCatching {
            val unit = Currency.getInstance(code)
            val digits = unit.defaultFractionDigits.coerceAtLeast(0)
            localCurrencyFormat().apply {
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
