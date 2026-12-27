package to.iris.market

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EscrowModelsTest {
    private fun card(id: String, outcome: String = "", joined: Boolean = false, people: List<String> = listOf("buyer", "seller", "me")) = EscrowInboxCard(id, "Chair", people, "chair", 2000, outcome, "order-$id", joined)
    private fun order(id: String, buyer: String = "buyer", trade: String? = null, status: String = "accepted", step: OrderNextStep? = null) = MarketOrder(id, buyer, "seller",
        listOf(OrderItem("chair", "Chair", "8", "EUR", 1)), "", status, 0, 0, Shipment(emptyList(), null, null), false, "sent", null).copy(escrowTradeId = trade, nextStep = step)
    private fun listing(id: String, author: String, tags: List<String> = emptyList(), mine: Boolean = false, price: String = "1000", currency: String = "SATS", createdAt: Long = 0) =
        Listing(id, author, id, "", "offer", price, currency, "", "Other", null, false, mine, "active", "sent", null, null, tags = tags, createdAt = createdAt)
    private val me = MarketSnapshot(publicKey = "me", messagingReady = true)

    @Test fun jobsThatNeedTheProviderComeFirst() {
        // Without the setting, only trades someone already joined or ordered stay.
        val state = me.copy(escrowInvites = listOf(card("done", "release", true), card("open", joined = true), card("dispute", "disputed", true), card("bought", joined = true, people = listOf("me", "seller", "helper")), card("unseen")))
        assertEquals(listOf("dispute", "done", "open"), state.escrowJobs.map { it.id })
        assertEquals(1, state.waitingForMe)
        assertEquals("Help requested", state.escrowJobs.first().status)
        assertTrue(card("invited").needsProvider)
        assertFalse(card("declined", "declined").needsProvider)
        assertEquals("Invitation", card("invited").status)
    }
    @Test fun theBadgeCountsOrdersAndJobs() {
        val state = me.copy(orders = listOf(order("one", step = OrderNextStep("accept", true, "Answer", "")), order("two", step = OrderNextStep("wait", false, "Wait", ""))), escrowInvites = listOf(card("dispute", "disputed", true)))
        assertEquals(2, state.waitingForMe)
    }
    @Test fun aTradeWithoutAnOrderWaitsForAsLongAsItNeedsThisPerson() {
        val people = listOf("me", "seller", "helper"); val none = emptySet<String>()
        val asked = card("asked", people = people); val joined = card("in", joined = true, people = people)
        assertEquals(listOf(true, false, false), listOf(asked, joined, card("over", "declined", people = people)).map { it.waitsFor("me", none) })
        assertFalse("A provider finds jobs in Orders", card("job").waitsFor("me", none))
        assertEquals(listOf("Accept or decline", "In progress"), listOf(asked, joined).map { it.standing("me") { name -> name } })
        val turns = listOf("pay", "deliver", "return").map { joined.copy(needs = it) }
        assertEquals(listOf("Your turn to pay", "Money locked, your turn", "They want their money back"), turns.map { it.standing("me") { name -> name } })
        val waits = listOf("seller", "provider", "locked", "settling").map { joined.copy(awaits = it) }
        assertEquals(listOf("Waiting for SELLER", "Waiting for HELPER", "Money locked until you release it", "Money on its way"), waits.map { it.standing("me") { name -> name.uppercase() } })
        assertEquals("Money locked", waits[2].progress("helper") { it })
        assertEquals(listOf(true, true, true), turns.map { it.waitsFor("me", none) })
        // Handing something over leaves no trace here, so opening it is enough.
        assertEquals(listOf(true, false, true), turns.map { it.waitsFor("me", setOf("in")) })
    }
    @Test fun whatBelongsToAnOrderIsShownThere() {
        val state = me.copy(escrowInvites = listOf(card("asked", joined = true), card("bought", joined = true)), orders = listOf(order("one", trade = "bought")))
        assertEquals(listOf("asked"), state.unorderedTrades.map { it.id })
    }
    @Test fun disputesStayVisibleInTheList() {
        for (key in listOf("trouble-tell", "trouble-wait", "return-decide", "return-wait", "refunded-buyer", "refunded-seller"))
            assertEquals(key, order("one", step = OrderNextStep(key, true, "Title", "Detail", protected = true)).openStep?.key)
    }
    @Test fun onlyOpenTradesRunInTheBackground() {
        val trades = me.copy(orders = listOf(order("order-refunded", buyer = "me", trade = "refunded"), order("order-settled", buyer = "me", trade = "settled", status = "cancelled")),
            escrowInvites = listOf(card("open", joined = true), card("paid", "release", true), card("refunded", "refund", true), card("settled", "refund", true), card("other", "refund", true), card("new")))
        assertEquals(listOf("open", "refunded"), trades.unattendedTrades)
        // A seller's order ends too when the money goes back.
        val sale = { id: String, key: String -> order("order-$id", trade = id, step = OrderNextStep(key, false, "Title", "")) }
        // Money that went to the seller leaves the order open, and nothing is left for the payment to do.
        assertEquals(listOf("refunded"), me.copy(orders = listOf(sale("refunded", "refunded-seller"), sale("decided", "decided-seller"), sale("paid", "deliver")),
            escrowInvites = listOf(card("refunded", "refund", true), card("decided", "release", true), card("paid", "release", true))).unattendedTrades)
        assertEquals(emptyList<String>(), trades.copy(demo = true).unattendedTrades)
        assertEquals(emptyList<String>(), trades.copy(messagingReady = false).unattendedTrades)
        assertNotEquals(trades.escrowPageRevision, trades.copy(orders = trades.orders.map { it.copy(status = "delivered") }).escrowPageRevision)
    }
    @Test fun providersWhoAlreadyHaveAListing() {
        assertFalse(me.offersEscrow)
        assertFalse(me.copy(listings = listOf(listing("service", "other", listOf("escrow-provider")))).offersEscrow)
        assertTrue(me.copy(listings = listOf(listing("service", "me", listOf("escrow-provider"), mine = true))).offersEscrow)
    }
    @Test fun aProviderIsSuggestedUnlessItIsPartOfTheOrder() {
        val chosen = EscrowDefault("helper", "Helper", "Run by software")
        val state = me.copy(escrowDefault = chosen)
        assertEquals(chosen, state.suggestedProvider(listing("chair", "seller")))
        assertNull(me.suggestedProvider(listing("chair", "seller")))
        assertNull(state.suggestedProvider(listing("chair", "helper")))
        assertNull(state.copy(publicKey = "helper").suggestedProvider(listing("chair", "seller")))
        val rated = state.copy(satsDisplayPrice = PriceDisplay(0.001, "EUR", true, false))
        assertEquals(20_000L, rated.sats(listing("chair", "seller", price = "10", currency = "EUR"), 2))
        assertNull(rated.sats(listing("chair", "seller", price = ""), 1))
    }
    @Test fun anOrderWithoutATotalAsksForTheAmountNext() {
        val choice = OrderPaymentChoice(protected = true)
        choice.provider = EscrowDefault("helper", "Helper", "Run by software")
        assertFalse(choice.choosesProvider)
        choice.needsAmount = true
        assertTrue(choice.choosesProvider)
        assertEquals("Continue", choice.nextTitle)
        choice.otherProvider = true
        assertEquals("Choose escrow provider", choice.nextTitle)
        choice.choose(false)
        assertFalse(choice.choosesProvider)
    }
    @Test fun theBuyerChoosesWhenNothingCanBeSuggested() {
        val choice = OrderPaymentChoice(protected = true)
        assertTrue(choice.choosesProvider)
        choice.provider = EscrowDefault("helper", "Helper", "")
        assertFalse(choice.choosesProvider)
        choice.otherProvider = true
        assertTrue(choice.choosesProvider)
        choice.protected = false
        assertFalse(choice.choosesProvider)
        assertEquals(64, choice.tradeId.length)
    }
    @Test fun aPaymentKnowsWhatIsMissingAndIsOnlyMadeOnce() {
        assertEquals(1200L, missingSats("Not enough money in this wallet. Add 1200 sats"))
        assertNull(missingSats("Not enough money in this wallet. Add 0 sats"))
        assertNull(missingSats("The wallet service is busy."))
        assertNull(missingSats(null))
        val first = orderPaymentRequestId("order", "https://mint.example", "100")
        assertEquals(first, orderPaymentRequestId("order", "https://mint.example", "100"))
        assertNotEquals(first, orderPaymentRequestId("order", "https://mint.example", "101"))
        assertEquals(first, orderPaymentRequestId("order", "https://mint.example", "100", round = 0))
        assertNotEquals(first, orderPaymentRequestId("order", "https://mint.example", "100", round = 1))
        assertTrue(orderPaymentRequestId("order", "https://mint.example", "100", returning = true).startsWith("order-return:"))
    }
    @Test fun everyCourierIsListedAndKnownOnesComeFirst() {
        val tags = NativeTransportType.PARCEL.tags
        fun person(id: String, distance: Int?) = PublicPerson(id, id, null, PublicConnection(null, distance, 0, ""))
        val state = MarketSnapshot(publicKey = "seller", used = UsedPlaces(couriers = listOf("used")), people = mapOf("friend" to person("friend", 1), "far" to person("far", 3)),
            listings = listOf(listing("new", "new", tags), listing("far", "far", tags), listing("friend", "friend", tags), listing("used", "used", tags),
                listing("ride", "driver", NativeTransportType.PASSENGER.tags), listing("own", "seller", tags), listing("buyer", "buyer", tags), listing("chair", "shop"), listing("gone", "late", tags).copy(expiresAt = 10)))
        assertEquals(listOf("used", "friend", "far", "new"), couriersFor(order("one"), state, now = 100).map { it.id })
        val dropped = state.copy(used = UsedPlaces(couriers = listOf("used"), dropped = listOf("used")))
        assertEquals("whoever just cancelled comes last", listOf("friend", "far", "new", "used"), couriersFor(order("one"), dropped, now = 100).map { it.id })
    }
    @Test fun anOrderWhoseMoneyCameBackIsNotCalledDelivered() {
        assertEquals("Delivered", order("one", status = "delivered").statusLabel)
        assertEquals("Refunded", order("one", status = "delivered", step = OrderNextStep("refunded", false, "Refunded", "")).statusLabel)
    }
    @Test fun onlySomethingPricedInTestMoneyIsPaidWithTestMoney() {
        val eur = order("one"); assertFalse(eur.testPriced)
        val test = OrderItem("lamp", "Lamp", "8", "TESTSAT", 3)
        assertTrue(eur.copy(items = listOf(test)).testPriced)
        assertFalse(eur.copy(items = eur.items + test).testPriced); assertFalse(eur.copy(items = emptyList()).testPriced)
    }
    @Test fun moneyThatWasAlreadyTakenIsSaidPlainly() {
        assertNotNull(WalletWords.gone("This money was already spent")); assertNull(WalletWords.gone("The mint is away"))
        assertEquals(WalletWords.HELD, WalletWords.known("The payment service still holds this money. It isn’t lost. Try again later.")); assertEquals(WalletWords.GONE, WalletWords.known("This money was already spent")); assertNull(WalletWords.known("The mint is away"))
    }
    /** The same expectations as in the web app's people tests. */
    @Test fun peopleWithoutAPhotoLookTheSameAsOnTheWeb() {
        assertEquals(NativeDefaultPicture(240, setOf(0 to 0, 0 to 4, 1 to 3, 2 to 1, 2 to 4, 4 to 0, 4 to 4, 3 to 3)), NativeDefaultPicture.of("11".repeat(32)))
        assertEquals(NativeDefaultPicture(0, setOf(0 to 0, 0 to 4, 1 to 1, 1 to 4, 2 to 0, 4 to 0, 4 to 4, 3 to 1, 3 to 4)), NativeDefaultPicture.of("ab".repeat(32)))
        assertEquals(emptySet<Pair<Int, Int>>(), NativeDefaultPicture.of("").cells)
    }
    @Test fun peopleWithoutAProfileKeepOneName() {
        val name = PublicPerson.unnamed("abc").name
        assertEquals(NativeProfileNames.name("abc"), name)
        assertEquals(name, MarketSnapshot().person("abc").displayName)
        assertEquals(name, PublicPerson("abc", "Unnamed user", null, PublicConnection(null, null, 0, "")).displayName)
    }
}
