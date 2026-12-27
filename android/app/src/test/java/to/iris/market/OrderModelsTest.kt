package to.iris.market

import java.util.Locale
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class OrderModelsTest {
    private val locale = Locale.getDefault()
    @Before fun useOneFormat() = Locale.setDefault(Locale.US)
    @After fun restoreFormat() = Locale.setDefault(locale)
    private val route = OrderDeliveryRequest(OrderDeliveryPlace("Pickup", "Shop"), OrderDeliveryPlace("Destination", "Home"))
    private fun stop(id: String, courier: String? = null, status: String = "pending") = DeliveryStop(id, id, "$id address", null, courier, status)
    private fun order(status: String = "accepted", stops: List<DeliveryStop> = emptyList(), id: String = "order", updated: Long = 0) = MarketOrder(id, "buyer", "seller",
        listOf(OrderItem("desk", "Desk", "8", "EUR", 1)), "", status, 0, updated, Shipment(stops, null, null), false, "sent", null)
    private fun step(key: String = "pay", yours: Boolean = true, protected: Boolean = false) = OrderNextStep(key, yours, "Title", "Detail", protected)

    @Test fun aFlatNumberKeepsTheMapPointAndAnotherHouseDoesNot() {
        assertTrue(addressContinues("Helsinginkatu 1 A 5", "Helsinginkatu 1")); assertTrue(addressContinues("helsinginkatu 1", "Helsinginkatu 1"))
        assertFalse(addressContinues("Helsinginkatu 12", "Helsinginkatu 1")); assertFalse(addressContinues("Mannerheimintie 1", "Helsinginkatu 1"))
        assertFalse(addressContinues("Helsinginkatu 1, Kerava", "Helsinginkatu 1")); assertTrue(addressContinues("Helsinginkatu 1, Kerava, door code 12", "Helsinginkatu 1, Kerava"))
    }

    @Test fun aRideSaysHowManyPeopleAreGoing() {
        val asked = order("requested").copy(deliveryRequest = route.copy(passengers = 3), nextStep = step())
        assertEquals("3 people · Shop → Home", asked.trip)
        assertEquals("1 person", route.copy(passengers = 1).people)
        assertNull(route.people); assertEquals("Shop → Home", asked.copy(deliveryRequest = route).trip)
    }
    @Test fun theCourierWhoCarriesItIsAskedBeforeOneWhoLeft() {
        val job = { id: String, status: String, at: Long -> order(status).copy(id = id, sourceOrderId = "sale", createdAt = at) }
        val jobs = listOf(job("first", "cancelled", 1), job("second", "cancelled", 2), job("now", "in-transit", 3))
        val sale = order().copy(id = "sale")
        assertEquals("now", jobs.courierJob(sale.copy(deliveryOrderId = "now"))?.id)
        assertEquals("second", jobs.courierJob(sale)?.id)
        assertNull(emptyList<MarketOrder>().courierJob(sale))
    }
    @Test fun oneFormatForEveryPriceHoweverSmall() {
        assertEquals("4,000 sats", MarketMoney.amount(4000.0, "SATS"))
        assertEquals("12 test sats", MarketMoney.amount(12.0, "TESTSATS"))
        assertEquals("0.00012 BTC", MarketMoney.amount(0.00012, "BTC"))
        assertEquals("€7.50", MarketMoney.amount(7.5, "eur"))
        assertEquals("¥1,200", MarketMoney.amount(1200.0, "JPY"))
        assertEquals("$0.0012", MarketMoney.amount(0.0012, "USD"))
        assertEquals("$0.00", MarketMoney.amount(0.0, "USD"))
        assertEquals("5.0 COFFEE", MarketMoney.amount(5.0, "COFFEE"))
    }
    @Test fun walletAmountsUseTheRateOnlyWhenItFits() {
        val rate = PriceDisplay(0.0005, "USD", true, false)
        assertEquals("$1.00", MarketMoney.display(2000, "USD", false, rate))
        assertEquals("$1.00 · older rate", MarketMoney.display(2000, "USD", false, rate.copy(stale = true)))
        assertEquals("2,000 sats", MarketMoney.display(2000, "EUR", false, rate))
        assertEquals("2,000 sats", MarketMoney.display(2000, "USD", false, null))
        assertEquals("2,000 sats", MarketMoney.display(2000, "USD", false, rate.copy(amount = Double.NaN)))
        assertEquals("2,000 test sats", MarketMoney.display(2000, "USD", true, rate))
        assertEquals("0.00002 BTC", MarketMoney.display(2000, "BTC", false, null))
    }
    @Test fun aFinishedOrderHasNoOpenStep() {
        val order = order().copy(nextStep = step())
        assertTrue(order.waitsForMe)
        assertFalse(order.copy(archived = true).waitsForMe)
        assertFalse(order.copy(nextStep = step(yours = false)).waitsForMe)
        for (key in listOf("done-buyer", "done-check", "done-seller", "cancelled")) assertNull(order.copy(nextStep = step(key)).openStep)
        assertNull(order().openStep)
    }
    @Test fun aProtectedPaymentShowsItsOwnStep() {
        val order = order().copy(nextStep = step())
        assertEquals(step(), order.pageStep)
        assertEquals(step(protected = true), order.copy(nextStep = step(protected = true)).pageStep)
        val escrow = order.copy(escrowTradeId = "trade")
        assertEquals(step(), escrow.pageStep)
        assertNull(escrow.copy(nextStep = step(protected = true)).pageStep)
        assertNull(escrow.copy(held = true).pageStep)
        assertEquals(step(), escrow.copy(held = true, status = "in-transit").pageStep)
    }
    @Test fun codesAppearOnlyWhileTheyMeanSomething() {
        val pickup = OrderHandoff("pickup", "show"); val dropoff = OrderHandoff("dropoff", "scan")
        val order = order().copy(handoffs = listOf(pickup, dropoff))
        assertEquals(listOf(pickup), order.currentHandoffs)
        assertEquals(listOf(pickup, dropoff), order.copy(status = "in-transit").currentHandoffs)
        assertEquals(listOf(dropoff), order.copy(status = "in-transit", deliveryRequest = route).currentHandoffs)
        val merchant = order.copy(handoffs = listOf(OrderHandoff("pickup", "scan")), pickupReceiptRole = "merchant")
        assertTrue(merchant.scansPickup)
        assertEquals(emptyList<OrderHandoff>(), merchant.currentHandoffs)
        assertFalse(merchant.copy(actions = listOf(OrderAction("confirm-handover", "Confirm"))).scansPickup)
        assertFalse(merchant.copy(pickupReceipt = PickupReceipt("confirmed", 1, 2)).scansPickup)
        assertFalse(merchant.copy(status = "delivered").scansPickup)
        assertFalse(merchant.copy(handoffs = listOf(OrderHandoff("pickup", "checked"))).scansPickup)
        assertFalse(merchant.showsPickupReceipt)
        assertTrue(merchant.copy(pickupReceiptRole = "collector").showsPickupReceipt)
        assertFalse(merchant.copy(pickupReceiptRole = "collector", status = "delivered").showsPickupReceipt)
        assertTrue(merchant.copy(status = "delivered", pickupReceipt = PickupReceipt("confirmed", 1, 2)).showsPickupReceipt)
        assertEquals("Scan drop-off code", dropoff.buttonLabel)
        assertEquals("Pickup verified on this device", OrderHandoff("pickup", "checked").buttonLabel)
    }
    @Test fun theCoreNamesTheMoneyToCollectOrTakeBack() {
        val chats = listOf(Conversation("seller", "", listOf(Message("text", "Hello", false, null), Message("money", "", true, null, CashuPayment("code", "100", "https://mint.example", "sat", "unverified")))))
        assertEquals("code", order().copy(moneyMessage = "money").money(chats)?.token)
        assertNull(order().money(chats))
        assertNull(order().copy(moneyMessage = "text").money(chats))
        assertNull(order().copy(moneyMessage = "gone").money(chats))
    }
    @Test fun anOpenOrderReadsTheCouriersUpdatesToo() {
        fun update(id: String, order: String = "order", unread: Boolean = true, update: Boolean = true) = Message(id, "", false, order, unread = unread, update = update)
        val chats = listOf(Conversation("seller", "", listOf(update("accepted"), update("seen", unread = false), update("words", update = false), update("elsewhere", "other"))),
            Conversation("courier", "", listOf(update("on the way"), update("asked already"))))
        assertEquals(listOf("accepted", "on the way"), chats.updatesOf("order", setOf("asked already")))
    }
    @Test fun onlyTheSellerOfACancelledOrderSendsMoneyBack() {
        val cancelled = order("cancelled").copy(nextStep = OrderNextStep("cancelled-return", true, "", ""))
        assertTrue(cancelled.returnsMoney("seller"))
        assertFalse(cancelled.returnsMoney("buyer"))
        assertFalse(cancelled.copy(status = "accepted").returnsMoney("seller"))
        assertFalse(cancelled.copy(nextStep = OrderNextStep("cancelled", false, "", "")).returnsMoney("seller"))
    }
    /** Couriers and shops are often paid once it has arrived, so only cancelling ends that. */
    @Test fun anOrderCanBePaidUntilItIsCancelled() {
        val asked = OrderPayment("https://mint.example", "350", "sat", "requested")
        for (status in listOf("accepted", "in-transit", "delivered")) {
            assertEquals(status, "350", order(status).copy(payment = asked).due("buyer")?.amount)
            assertNull(order(status).copy(payment = asked).due("seller"))
        }
        assertNull(order("cancelled").copy(payment = asked).due("buyer"))
        assertNull(order("delivered").copy(payment = asked.copy(status = "received")).due("buyer"))
        assertNull(order("accepted").copy(payment = asked.copy(amount = "0")).due("buyer"))
        val owed = order("cancelled").copy(payment = asked.copy(status = "received"), nextStep = OrderNextStep("cancelled-return-other", true, "", ""))
        assertEquals("350", owed.due("seller")?.amount)
        assertNull(owed.due("buyer"))
    }
    @Test fun paymentMessagesSayWhereTheMoneyIs() {
        val payment = CashuPayment("code", "100", "https://mint.example", "sat", "unverified")
        assertEquals("Sent. Whoever gets it still has to collect it.", payment.state(mine = true))
        assertEquals("Open it in your wallet to keep the money.", payment.state(mine = false))
        assertEquals(listOf("You took it back", "In your wallet"), listOf(true, false).map(payment.copy(status = "kept")::state))
        assertEquals(listOf("Collected", "Already collected, or taken back"), listOf(true, false).map(payment.copy(status = "gone")::state))
        assertFalse(payment.used)
        assertTrue(listOf("kept", "gone", "again").all {payment.copy(status = it).used})
        assertEquals("The same code as before, so it holds no new money.", payment.copy(status = "again").state(mine = false, refund = true))
        val message = Message("m", "Here you go: Cashu payment Thanks!", false, cashu = payment)
        assertEquals(listOf("Here you go: Thanks!", "Here you go: payment code Thanks!"), listOf(message.words, message.line))
        val words = message.copy(id = "w", text = "Hello", cashu = null, unread = true)
        val collected = message.copy(text = "Cashu payment", cashu = payment.copy(status = "kept"))
        assertTrue(listOf(words, collected).hasUnread)
        assertFalse(listOf(words.copy(unread = false), collected).hasUnread)
        assertEquals(listOf("", "Payment"), listOf(message.copy(text = "Cashu payment").words, message.copy(text = "Cashu payment", cashu = null).words))
    }
    @Test fun courierJobsHaveTheirOwnListAndLeg() {
        val job = order(stops = listOf(stop("pickup"), stop("destination"))).copy(deliveryRequest = route)
        assertTrue(OrderList.TRANSPORT.contains(job, "seller"))
        assertFalse(OrderList.SALES.contains(job, "seller"))
        assertTrue(OrderList.PURCHASES.contains(job, "buyer"))
        assertTrue(OrderList.TRANSPORT.contains(order(stops = listOf(stop("a", "courier"))), "courier"))
        assertFalse(OrderList.SALES.contains(order().copy(archived = true), "seller"))
        assertTrue(OrderList.ARCHIVED.contains(order().copy(archived = true), "seller"))
        assertEquals("pickup", job.leg("seller")?.id)
        assertEquals("destination", job.copy(status = "in-transit").leg("seller")?.id)
        assertNull(job.leg("buyer"))
        assertNull(job.copy(status = "delivered").leg("seller"))
        assertNull(job.copy(shipment = job.shipment.copy(stops = listOf(stop("a"), stop("b")))).leg("seller"))
    }
    @Test fun ordersOpenOnTheListThatWaitsForThePerson() {
        val sale = order(id = "sale", updated = 5).copy(nextStep = step())
        val purchase = order(id = "purchase", updated = 9).copy(buyer = "seller", seller = "shop")
        assertEquals(OrderList.SALES, OrderList.first(listOf(purchase, sale), "seller"))
        assertEquals(OrderList.PURCHASES, OrderList.first(listOf(purchase, sale.copy(nextStep = null)), "seller"))
        assertEquals(OrderList.PURCHASES, OrderList.first(emptyList(), "seller"))
    }
    @Test fun lockedMoneyKeepsTheOrderInTheList() {
        val delivered = { key: String -> order("delivered").copy(nextStep = OrderNextStep(key, true, "", "")) }
        assertTrue(delivered("check-arrival").moneyWaits && delivered("trouble-wait").moneyWaits)
        assertTrue(delivered("cancelled-take-back").moneyWaits && delivered("cancelled-elsewhere").moneyWaits && delivered("cancelled-collect").moneyWaits)
        assertTrue(delivered("returning-buyer").moneyWaits && delivered("cancelled-unsent").moneyWaits)
        assertEquals(listOf("Refunding", "Refunding", "Refunded", "Decided", "Delivered"), listOf("returning-buyer", "returning-left", "refunded-seller", "decided-seller", "done-seller").map { delivered(it).statusLabel })
        assertTrue(delivered("returning-seller").isRefunded && !delivered("decided-seller").isRefunded)
        assertTrue(!delivered("cancelled").moneyWaits && !delivered("refunded-buyer").moneyWaits && !delivered("done-buyer").moneyWaits)
    }
    @Test fun eachPersonReadsWhoArrangesTheDelivery() {
        assertEquals("You arrange delivery", OrderFulfillment.MERCHANT_DELIVERY.label(buyer = false))
        assertEquals("Seller arranges delivery", OrderFulfillment.MERCHANT_DELIVERY.label(buyer = true))
        assertEquals("You arrange delivery", OrderFulfillment.BUYER_COURIER.label(buyer = true))
        assertEquals("Buyer picks up", OrderFulfillment.PICKUP.label(buyer = false))
    }
    @Test fun aPickupAddressIsNotARoute() {
        val pickup = order(stops = listOf(stop("pickup"))).copy(fulfillment = "pickup")
        assertEquals("pickup", pickup.pickupAddress?.id)
        assertNull(pickup.copy(fulfillment = "merchant-delivery").pickupAddress)
        assertNull(pickup.copy(shipment = pickup.shipment.copy(stops = listOf(stop("pickup", "courier")))).pickupAddress)
        assertNull(pickup.copy(shipment = pickup.shipment.copy(trackingUrl = "https://track.example")).pickupAddress)
        assertEquals("Awaiting collection", pickup.copy(status = "in-transit").statusLabel)
        assertEquals("Collected", pickup.copy(status = "delivered").statusLabel)
        assertEquals("On the way", order("in-transit").statusLabel)
    }
    @Test fun earlierAddressesFillOnlyEmptyFields() {
        val used = OrderDeliveryPlace("Delivery", "Home 1", listOf(1.0, 2.0))
        assertEquals("Home 1", OrderDeliveryPlace("Pickup").startingFrom(used).address)
        assertEquals("Pickup", OrderDeliveryPlace("Pickup").startingFrom(used).label)
        assertEquals("Shop", OrderDeliveryPlace("Pickup", "Shop").startingFrom(used).address)
        assertNull(OrderDeliveryPlace("Pickup", " ").named("Delivery"))
        assertEquals("Delivery", OrderDeliveryPlace("", "Shop").named("Delivery")?.label)
    }
    @Test fun askingForMoreThanAgreedIsNoticed() {
        val order = order("accepted").copy(items = listOf(OrderItem("lamp", "Lamp", "6", "SATS", 1)), askSats = 6)
        assertEquals(listOf(false, true), listOf(6L, 7L).map(order::isMoreThanAgreed))
        val euros = order.copy(items = listOf(OrderItem("lamp", "Lamp", "5", "EUR", 1)), askSats = 10_000)
        assertEquals(listOf(false, true), listOf(11_000L, 11_001L).map(euros::isMoreThanAgreed))
        // A price in euros stands beside the sats it asks for; sats need no second amount.
        assertEquals(listOf(null, euros.items.single().displayPrice), listOf(order.askWorth, euros.askWorth))
        assertEquals(false, order.copy(askSats = null).isMoreThanAgreed(60))
    }
    @Test fun askingForLessSaysThatTheRestIsNotOwed() {
        val order = order("accepted").copy(items = listOf(OrderItem("lamp", "Lamp", "35", "TESTSAT", 1)), askSats = 35)
        assertEquals(listOf(true, false, false), listOf(20L, 35L, 36L).map(order::isLessThanAgreed))
        val euros = order.copy(items = listOf(OrderItem("lamp", "Lamp", "5", "EUR", 1)), askSats = 10_000)
        assertEquals(listOf(true, false), listOf(8_999L, 9_000L).map(euros::isLessThanAgreed))
        val asked = order.copy(payment = OrderPayment("https://testnut.cashu.space", "20", "sat", "requested"), wholeSats = 35)
        assertEquals("The order comes to 35 test sats. You are asked for less, and won’t owe the rest.", asked.askDiffers(order.buyer, "Sam"))
        assertEquals("The order comes to 35 test sats. You asked for less, so they won’t owe you the rest.", asked.askDiffers(order.seller, "Bea"))
        // The buyer sent the whole price just before the seller asked for less.
        val sent = asked.copy(refunded = "35", moneyMessage = "m")
        assertEquals("You now ask for 20 test sats. Bea had already sent this.", sent.askDiffers(order.seller, "Bea"))
        assertEquals("Sam now asks for 20 test sats. You had already sent this.", sent.askDiffers(order.buyer, "Sam"))
        assertNull(asked.copy(wholeSats = null).askDiffers(order.buyer, "Sam"))
    }
    @Test fun aRefundedJobIsHistory() {
        val job = { status: String, key: String, yours: Boolean -> order(status).copy(nextStep = OrderNextStep(key, yours, "", "")).isOpenJob }
        assertEquals(listOf(true, true, true), listOf(job("accepted", "job-pickup", true), job("delivered", "ask-payment", true), job("cancelled", "cancelled-collect", true)))
        assertEquals(listOf(false, false, false), listOf(job("accepted", "refunded-seller", false), job("cancelled", "cancelled-other", false), job("delivered", "done-seller", false)))
    }
    @Test fun onlyPricesTheMarketCanReadAreReviewed() {
        assertEquals(emptyList<String>(), listOf("", "12", "18,50", "1 200", "0,125", "18.", ".5", "1200.55").filterNot(::readablePrice))
        assertEquals(emptyList<String>(), listOf("abc12", "1,200", "12€", "-4", "1.200,50", "1,2,3").filter(::readablePrice))
    }
    @Test fun checkoutKnowsTheTotalInSats() {
        val listing = Listing(id = "seller:desk", author = "seller", title = "Desk", description = "", side = "offer",
            price = "12", currency = "EUR", location = "", category = "Home", imageUrl = null, saved = false, mine = false,
            status = "active", delivery = "sent", relevance = null, relevanceShow = null)
        val state = MarketSnapshot(satsDisplayPrice = PriceDisplay(0.001, "EUR", true, false))
        assertEquals(24000L, state.sats(listing, 2))
        assertEquals(24L, state.sats(listing.copy(currency = "SATS"), 2))
        assertNull(state.sats(listing.copy(currency = "USD"), 2))
        assertNull(state.sats(listing.copy(price = ""), 2))
        assertNull(state.sats(listing, 0))
        assertEquals("Negotiable", listing.copy(price = "").displayPrice)
        assertEquals("Make an offer", listing.copy(price = "", side = "request").displayPrice)
        assertEquals("Free", listing.copy(price = "0").displayPrice)
    }
}
