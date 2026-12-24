package to.iris.market

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import to.iris.market.WalletWords.Entry
import to.iris.market.WalletWords.Money

class WalletWordsTest {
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
        assertEquals(Entry("Locked for an order", direction = -1), WalletWords.entry("escrow_funded", "complete"))
        assertEquals(Entry("Order money received", direction = 1), WalletWords.entry("escrow_received", "complete"))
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
