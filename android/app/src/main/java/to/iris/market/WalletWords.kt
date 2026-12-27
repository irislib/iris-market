package to.iris.market

/** What the wallet page says about money, apart from how it looks. */
internal object WalletWords {
    /** How often an open wallet looks again for money on its way, and for how long. */
    const val LOOKS = 15
    const val LOOK_AGAIN = 20_000L
    /** The same while a code is on the screen for somebody to scan. */
    const val CODE_LOOKS = 30
    const val CODE_LOOK_AGAIN = 10_000L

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
            kind == "escrow_funded" && known -> if (pending) Entry("Locking for an order", "Not finished yet", -1) else Entry("Locked for an order", direction = -1)
            kind == "escrow_received" && status == "complete" -> Entry("Order money received", direction = 1)
            kind == "escrow_refunded" && status == "complete" -> Entry("Order money came back", direction = 1)
            kind == "used_elsewhere" -> Entry("Used on another device", direction = -1)
            kind == "held" -> Entry("Held by the payment service", "It isn’t lost, and comes back later")
            else -> Entry("Payment", when (status) { "pending" -> "Not finished yet"; "expired" -> "Not completed"; "reclaimed" -> "Taken back"; else -> null })
        }
    }

    /** Why money is missing that was there a moment ago. */
    const val ELSEWHERE_USED = "Some of this wallet’s money was used on another device."

    /** A payment code of this person that somebody else used before they took it back. */
    const val USED = "Somebody has already used this code, so the money is theirs now. It can’t come back."
    const val HELD = "The payment service still holds this money. It isn’t lost, and comes back later."

    /** A payment code that was already used, which the wallet only names in its own terms. */
    const val GONE = "This money is gone: it was already collected, or the sender took it back. Check your wallet."
    /** The same for somebody who sent it and wants it back. */
    const val SENT_GONE = "This payment is gone: it was collected, or you took it back on your other device."
    fun gone(reason: String?): String? = if (reason?.contains("already spent", ignoreCase = true) == true) GONE else null

    /** What the wallet knows about money that it could not move, in the words of this page. */
    fun known(reason: String?): String? = gone(reason) ?: if (reason?.contains("still holds this money", ignoreCase = true) == true) HELD else null

    /** Tells backups apart by person and day. Only letters and digits of the name go into it. */
    fun backupName(person: String, day: java.time.LocalDate = java.time.LocalDate.now()): String =
        listOf("iris-market-wallet", person.split(Regex("[^\\p{L}\\p{N}]+")).filter(String::isNotEmpty).joinToString("-").take(40), day.toString()).filter(String::isNotEmpty).joinToString("-") + ".json"
    /** Why the button below stays off while somebody types. */
    fun passwordHint(password: String): String? = "The password of a backup has at least 12 characters.".takeIf { password.isNotEmpty() && password.toByteArray().size < 12 }
    fun passwordProblem(password: String, repeated: String): String? = when {
        repeated.isEmpty() -> null
        password.toByteArray().size < 12 -> "Use at least 12 characters."
        password != repeated -> "The two passwords are not the same."
        else -> null
    }
    /** Why a backup did not open or could not take the place of the wallet here. */
    fun restoreProblem(reason: String?): String {
        fun says(vararg words: String) = words.any { reason?.contains(it, ignoreCase = true) == true }
        return when {
            says("belongs to another profile") -> "This backup belongs to another profile. Sign in with that profile first, then restore it here."
            says("password is incorrect") -> "That password doesn’t open this backup. Check it and try again."
            says("still in use") -> "The wallet on this device has been used, so it stays as it is."
            says("could not be checked for new money") -> "The wallet on this device could not be checked for new money first. Check your connection and try again."
            says("Invalid native wallet backup", "Unsupported wallet backup") -> "This file isn’t a wallet backup from Iris Market."
            else -> "This backup could not be restored. Check the file and its password."
        }
    }
    /** What to do first when a backup can't take the place of the wallet here. */
    fun keeps(reason: String): String = when (reason) {
        "money" -> "A backup takes the place of the wallet on this device, so this one has to be empty first. Send its money out, then restore the backup here."
        "unfinished" -> "A payment in this wallet isn’t finished yet. Take it back or wait until it has been used, then restore the backup here."
        else -> "This wallet may still hold the key to a protected order, so a backup can’t take its place. Restore the backup on another device."
    }
    /** What checking a restored wallet found out. Amounts are already in words, or null for nothing. */
    fun checked(gone: String?, found: String?): String = listOfNotNull(
        "Your wallet is checked and ready.",
        gone?.let { "$it from the backup had already been used." },
        found?.let { "$it that came in after the backup is here too." },
    ).joinToString(" ")
    const val EMPTY_BACKUP = "There is no money left in this backup."
    const val ELSEWHERE = "Money in a wallet on another phone or in a browser stays there until you move it here with a backup."
    const val UNREACHED_BACKUP = "The money in this backup could not be reached. Check your connection and try again."
    /** What opening a browser's backup brought here. Amounts are already in words, or null for nothing. */
    fun collected(amount: String?, left: String?, unfinished: Boolean, locked: String? = null): String = listOfNotNull(
        when { amount != null -> "$amount moved here from your browser wallet."; left != null -> UNREACHED_BACKUP; locked != null -> "There is nothing to move from this backup."; else -> EMPTY_BACKUP },
        left?.takeIf { amount != null }?.let { "$it could not be reached yet. Open the same backup again later." },
        locked?.let { "$it stays locked in a protected order until that order is settled." },
        "The browser had not finished a payment. Open this backup in a browser to see it.".takeIf { unfinished },
    ).joinToString(" ")

    /** Why somebody saves a backup file. [outside] names services that the words don't ask, [words] says whether they cover this wallet. */
    fun whyBackup(words: Boolean, outside: List<String>): String = when {
        !words -> "A backup file brings your money back if you lose this device. Save a new one after you add or receive money."
        outside.isEmpty() -> "Your 12 words bring this money back. A backup file is one more way, and also keeps the list of payments."
        else -> "Your 12 words don’t find the money kept by ${outside.joinToString(" and ")}. A backup file brings it back, so save a new one after you add or receive money."
    }
    /** Why somebody writes the words down, naming only what they really bring back. */
    fun wordsBring(orders: Boolean, money: Boolean): String {
        val things = listOfNotNull("name", "listings", "reviews", "orders".takeIf { orders }, "money".takeIf { money })
        return "Nobody can reset it for you. Your 12 words bring back your ${things.dropLast(1).joinToString(", ")} and ${things.last()}." + if (orders) "" else " You can keep a locked copy of your orders online too."
    }
    fun backupOpens(words: Boolean): String = "You can open it in the app or in a browser. The app opens it only for this profile, so keep your ${if (words) "12 words" else "profile’s backup key"} too."
    /** What the twelve words brought from the person's other devices. */
    fun fromWords(amount: String?, left: String?, silent: List<String>): String = listOfNotNull(
        amount?.let { "$it came from your other devices." },
        left?.let { "$it could not be moved yet. Try again later." },
        silent.takeIf { it.isNotEmpty() }?.let { "${it.joinToString(" and ")} didn’t answer, so there may be more. Try again later." },
    ).joinToString(" ").ifEmpty { "There is no money left on your other devices." }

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
