package to.iris.market

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import to.iris.market.WalletWords.Entry
import to.iris.market.WalletWords.Money

class WalletWordsTest {
    @Test fun aBackupThatDoesNotOpenSaysWhy() {
        val reasons = listOf("This backup belongs to another profile; its wallet was preserved", "Backup password is incorrect or the backup was changed", "Invalid native wallet backup", "This wallet is still in use", "disk full", null)
        assertEquals("iris-market-wallet-Bea-Buyer-2-2026-12-25.json", WalletWords.backupName("Bea Buyer / 2", java.time.LocalDate.of(2026, 12, 25)))
        assertEquals("iris-market-wallet-2026-12-25.json", WalletWords.backupName("", java.time.LocalDate.of(2026, 12, 25)))
        assertEquals(null, WalletWords.passwordProblem("short", ""))
        assertTrue(WalletWords.passwordHint("short")!!.contains("12") && WalletWords.passwordHint("") == null && WalletWords.passwordHint("long enough to use") == null)
        assertTrue(WalletWords.passwordProblem("short", "short")!!.contains("12"))
        assertTrue(WalletWords.passwordProblem("long enough to use", "long enough to us")!!.contains("not the same"))
        assertEquals(null, WalletWords.passwordProblem("long enough to use", "long enough to use"))
        assertEquals(5, reasons.map(WalletWords::restoreProblem).toSet().size)
        assertTrue(WalletWords.restoreProblem(reasons[0]).contains("Sign in with that profile"))
        assertEquals(3, listOf("money", "unfinished", "protected").map(WalletWords::keeps).toSet().size)
    }
    @Test fun moneyFromABrowserSaysWhatArrivedAndWhatDidNot() {
        assertEquals("90 sats moved here from your browser wallet.", WalletWords.collected("90 sats", null, false))
        assertEquals(WalletWords.EMPTY_BACKUP, WalletWords.collected(null, null, false))
        assertEquals("There is no money left on your other devices.", WalletWords.fromWords(null, null, emptyList()))
        assertEquals("50 sats came from your other devices. a.example and b.example didn’t answer, so there may be more. Try again later.", WalletWords.fromWords("50 sats", null, listOf("a.example", "b.example")))
        assertEquals("Nobody can reset it for you. Your 12 words bring back your name, listings, reviews and money. You can keep a locked copy of your orders online too.", WalletWords.wordsBring(orders = false, money = true))
        assertTrue(WalletWords.wordsBring(orders = true, money = false).endsWith("name, listings, reviews and orders."))
        assertTrue(WalletWords.whyBackup(true, emptyList()).startsWith("Your 12 words bring this money back."))
        assertTrue(WalletWords.whyBackup(true, listOf("a.example")).startsWith("Your 12 words don’t find the money kept by a.example."))
        assertFalse(WalletWords.whyBackup(false, listOf("a.example")).contains("12 words"))
        assertTrue(WalletWords.backupOpens(true).endsWith("so keep your 12 words too."))
        assertEquals("Your wallet is checked and ready.", WalletWords.checked(null, null))
        assertEquals("Your wallet is checked and ready. 250 sats from the backup had already been used. 60 sats that came in after the backup is here too.", WalletWords.checked("250 sats", "60 sats"))
        assertEquals(WalletWords.UNREACHED_BACKUP, WalletWords.collected(null, "8 sats", false))
        assertEquals("90 sats moved here from your browser wallet. 20 sats stays locked in a protected order until that order is settled.", WalletWords.collected("90 sats", null, false, "20 sats"))
        assertTrue(WalletWords.collected(null, null, false, "20 sats").startsWith("There is nothing to move"))
        val some = WalletWords.collected("90 sats", "8 sats", true)
        assertTrue(some.contains("8 sats could not be reached yet") && some.contains("in a browser to see it"))
    }
    private val coinos = Money("https://mint.coinos.io", 200, false)
    private val other = Money("https://other.example", 900, false)
    private val test = Money("https://testnut.cashu.space", 5000, true)

    @Test fun everyKnownPaymentHasAPlainName() {
        assertEquals(Entry("Added", direction = 1), WalletWords.entry("top_up", "complete"))
        assertEquals(0, WalletWords.entry("top_up", "pending").direction)
        assertNotNull(WalletWords.entry("top_up", "pending").note)
        assertEquals("Not added", WalletWords.entry("top_up", "expired").title)
        assertEquals(Entry("Sent", direction = -1), WalletWords.entry("token_send", "complete"))
        assertEquals("Payment code not used yet", WalletWords.entry("token_send", "pending").note)
        assertEquals(Entry("Taken back"), WalletWords.entry("token_send", "reclaimed"))
        assertEquals(Entry("Received", direction = 1), WalletWords.entry("token_receive", "complete"))
        assertEquals(Entry("Sent", direction = -1), WalletWords.entry("lightning_payment", "complete"))
        assertEquals(Entry("Locking for an order", "Not finished yet", -1), WalletWords.entry("escrow_funded", "pending"))
        assertEquals(Entry("Locked for an order", direction = -1), WalletWords.entry("escrow_funded", "complete"))
        assertEquals(Entry("Order money received", direction = 1), WalletWords.entry("escrow_received", "complete"))
        assertEquals(Entry("Order money came back", direction = 1), WalletWords.entry("escrow_refunded", "complete"))
    }

    @Test fun unknownPaymentsStayNeutral() {
        assertEquals(Entry("Payment"), WalletWords.entry("something_new", "complete"))
        assertEquals(Entry("Payment", "Not finished yet"), WalletWords.entry("something_new", "pending"))
        assertEquals(Entry("Payment"), WalletWords.entry("token_receive", "something_new"))
    }

    @Test fun testMoneyIsNeverAddedToRealMoney() {
        assertEquals(WalletWords.Totals(1100, 5000), WalletWords.totals(listOf(coinos, test, other)))
        assertEquals(WalletWords.Totals(0, 5000), WalletWords.totals(listOf(test)))
        assertEquals(WalletWords.Totals(0, 0), WalletWords.totals(emptyList()))
        assertEquals(Long.MAX_VALUE, WalletWords.totals(listOf(coinos, Money("x", Long.MAX_VALUE, false))).real)
    }

    @Test fun paymentsComeFromTheChosenPlaceOrTheFullestOne() {
        assertEquals(listOf(other, coinos), WalletWords.sources(listOf(test, coinos, other), test = false))
        assertEquals(listOf(other, coinos, test), WalletWords.sources(listOf(test, coinos, other), test = true))
        assertEquals(coinos.mint, WalletWords.payer(listOf(other, coinos), coinos.mint))
        assertEquals(other.mint, WalletWords.payer(listOf(other), coinos.mint))
        assertEquals(coinos.mint, WalletWords.payer(emptyList(), coinos.mint))
    }
}
