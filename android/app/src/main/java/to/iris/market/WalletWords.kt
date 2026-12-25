package to.iris.market

/** What the wallet page says about money, apart from how it looks. */
internal object WalletWords {
    /**
     * [note] is what is still open or did not happen, null once the money has simply moved.
     * [direction] is 1 for money that came in, -1 for money that went out, 0 for neither or unknown.
     */
    data class Entry(val title: String, val note: String? = null, val direction: Int = 0)

    /** Every kind and status the core can report. A newer core may know more, so the rest stays neutral. */
    fun entry(kind: String, status: String): Entry {
        val pending = status == "pending"
        val known = pending || status == "complete"
        return when {
            kind == "top_up" && status == "expired" -> Entry("Not added", "The payment code ran out")
            kind == "top_up" && known -> if (pending) Entry("Adding money", "Waiting for the payment") else Entry("Added", direction = 1)
            kind == "token_send" && status == "reclaimed" -> Entry("Taken back")
            kind == "token_send" && known -> Entry("Sent", if (pending) "Payment code not used yet" else null, -1)
            kind == "token_receive" && known -> if (pending) Entry("Receiving", "Not finished yet") else Entry("Received", direction = 1)
            kind == "lightning_payment" && known -> if (pending) Entry("Sending", "On its way", -1) else Entry("Sent", direction = -1)
            kind == "escrow_funded" && status == "complete" -> Entry("Locked for an order", direction = -1)
            kind == "escrow_received" && status == "complete" -> Entry("Order money received", direction = 1)
            else -> Entry("Payment", when (status) { "pending" -> "Not finished yet"; "expired" -> "Not completed"; "reclaimed" -> "Taken back"; else -> null })
        }
    }

    /** A payment code that was already used, which the wallet only names in its own terms. */
    fun gone(reason: String?): String? = if (reason?.contains("already spent", ignoreCase = true) == true) "This money is gone: it was already collected, or the sender took it back. Check your wallet." else null

    data class Money(val mint: String, val sats: Long, val test: Boolean)
    data class Totals(val real: Long, val test: Long)
    /** Test money is never part of what somebody has. */
    fun totals(kept: List<Money>): Totals {
        fun sum(test: Boolean) = kept.filter { it.test == test }.fold(0L) { total, money -> if (money.sats > Long.MAX_VALUE - total) Long.MAX_VALUE else total + money.sats }
        return Totals(sum(false), sum(true))
    }
    /** Where a payment can come from, the largest amount first. Test money cannot pay a real invoice. */
    fun sources(kept: List<Money>, test: Boolean): List<Money> =
        kept.filter { it.sats > 0 && (test || !it.test) }.sortedWith(compareBy<Money> { it.test }.thenByDescending { it.sats })
    /** The place somebody chose if it has money, or else the one with the most. */
    fun payer(sources: List<Money>, chosen: String): String = (sources.firstOrNull { it.mint == chosen } ?: sources.firstOrNull())?.mint ?: chosen
}
