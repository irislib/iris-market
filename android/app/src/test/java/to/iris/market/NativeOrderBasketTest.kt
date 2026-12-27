package to.iris.market

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeOrderBasketTest {
    private val locale = java.util.Locale.getDefault()
    @org.junit.Before fun useOneFormat() = java.util.Locale.setDefault(java.util.Locale.US)
    @org.junit.After fun restoreFormat() = java.util.Locale.setDefault(locale)
    @Test fun basketLinesShowUnitPriceTimesCount() {
        assertEquals("4,000 sats", OrderItem("a", "Mittens", "2000", "SATS", 2).lineDisplayPrice)
        assertEquals("€7.50", OrderItem("b", "Pie", "2.50", "EUR", 3).lineDisplayPrice)
        assertEquals("1,500 sats", OrderItem("c", "Scarf", "1500", "SATS", 1).lineDisplayPrice)
        assertEquals("Negotiable", OrderItem("d", "Help", "", "EUR", 2).lineDisplayPrice)
    }
    @Test fun basketTotalStaysInTheItemsCurrency() {
        fun order(vararg items: OrderItem) = MarketOrder("o", "b", "s", items.toList(), "", "requested", 0, 0, Shipment(emptyList(), null, null), false, "sent", null)
        assertEquals("5,500 sats", order(OrderItem("a", "Scarf", "1500", "SATS", 1), OrderItem("b", "Mittens", "2000", "SATS", 2)).itemsTotal)
        assertEquals("€7.00 + 2,000 sats", order(OrderItem("a", "Scarf", "3", "EUR", 1), OrderItem("b", "Mittens", "2000", "SATS", 1), OrderItem("c", "Hat", "4", "EUR", 1)).itemsTotal)
        assertEquals(null, order(OrderItem("a", "Scarf", "3", "EUR", 1), OrderItem("b", "Mittens", "", "SATS", 1)).itemsTotal)
        assertEquals(null, order(OrderItem("a", "Scarf", "3", "EUR", 1)).itemsTotal)
    }
    @Test fun orderHistoryAndDetailUseTheTotalForRepeatedUnits() {
        val item = OrderItem("desk", "Desk", "8", "EUR", 2)
        val order = MarketOrder("o", "b", "s", listOf(item), "", "accepted", 0, 0,
            Shipment(emptyList(), null, null), false, "sent", null)
        assertEquals("€16.00", order.formattedTotal)
        assertEquals("€8.00", order.formattedPrice)
        val converted = PriceDisplay(12.0, "SATS", true, false)
        assertEquals("€16.00", order.copy(displayPrice = converted).formattedTotal)
        assertEquals("12 sats", order.copy(displayPrice = converted).formattedPrice)
        val basket = order.copy(items = listOf(item, item.copy(id = "chair")), displayPrice = converted)
        assertEquals(converted.formatted, basket.formattedPrice)
    }
    @Test fun anAgreedAmountReplacesAnOpenPrice() {
        val open = MarketOrder("o", "b", "s", listOf(OrderItem("a", "Fix a bike", "", "EUR", 1)), "", "accepted", 0, 0, Shipment(emptyList(), null, null), false, "sent", null)
        assertEquals("Negotiable", open.headline)
        assertEquals("1,500 test sats", open.copy(payment = OrderPayment("https://testnut.cashu.space", "1500", "sat", "requested")).headline)
        assertEquals("", open.copy(escrowTradeId = "t").headline)
        assertEquals("20 test sats", open.copy(escrowTradeId = "t", protectedPay = ProtectedPay("https://testnut.cashu.space", 20)).headline)
    }
    @Test fun deliveryIsPartOfTheTotal() {
        val vase = OrderItem("vase", "Vase", "20", "EUR", 1)
        val order = MarketOrder("o", "b", "s", listOf(vase), "", "accepted", 0, 0, Shipment(emptyList(), null, null), false, "sent", null)
        val delivered = order.copy(deliveryCost = DeliveryCost("4.90", "EUR"))
        assertEquals("€20.00", order.formattedTotal)
        assertEquals("€24.90", delivered.formattedTotal)
        assertEquals("€44.90", delivered.copy(items = listOf(vase.copy(quantity = 2))).formattedTotal)
        assertEquals("€20.00", order.copy(deliveryCost = DeliveryCost("0", "EUR")).formattedTotal)
        assertEquals("1 order · 24.9 EUR", OrderHistory.summary(listOf(delivered)))
        assertTrue(OrderHistory.csv(listOf(delivered), "b") { it }.contains("Purchase,Delivery,1,4.90,EUR,4.9"))
        assertEquals("Delivery · €4.90", DeliveryCost("4.90", "EUR").sentence)
        assertEquals("Delivery · $5.30", DeliveryCost("4.90", "EUR", PriceDisplay(5.3, "USD", true, false)).sentence)
        assertEquals("Free delivery", DeliveryCost("0", "EUR").sentence)
    }
    @Test fun totalsCountOnlyWhatWasSoldAndKept() {
        val order = MarketOrder("o", "b", "s", listOf(OrderItem("vase", "Vase", "20", "EUR", 1)), "", "delivered", 0, 0, Shipment(emptyList(), null, null), false, "sent", null)
        val refunded = order.copy(nextStep = OrderNextStep("refunded-buyer", false, "Refunded", ""))
        assertEquals("4 orders · 20 EUR", OrderHistory.summary(listOf(order, refunded, order.copy(status = "requested"), order.copy(status = "cancelled"))))
        assertEquals("Refunded", refunded.statusLabel)
        assertTrue(OrderHistory.csv(listOf(refunded), "s") { it }.contains(",refunded,"))
    }
    @Test fun checkoutAddsDeliveryOnceForTheWholeOrder() {
        val listing = Listing(id = "seller:vase", author = "seller", title = "Vase", description = "", side = "offer", price = "20", currency = "EUR", location = "", category = "Home",
            imageUrl = null, saved = false, mine = false, status = "active", delivery = "sent", relevance = null, relevanceShow = null, deliveryCost = DeliveryCost("5", "EUR"))
        val state = MarketSnapshot(satsDisplayPrice = PriceDisplay(0.001, "EUR", true, false))
        assertEquals("€45.00", listing.totalWith(listing.deliveryCost!!, 2))
        assertEquals("$52.00", listing.copy(priceDisplay = PriceDisplay(23.0, "USD", true, false)).totalWith(DeliveryCost("5", "EUR", PriceDisplay(6.0, "USD", true, false)), 2))
        assertEquals(40_000L, state.sats(listing, 2))
        assertEquals(45_000L, state.sats(listing, 2, listing.deliveryCost))
        assertEquals(40_000L, state.sats(listing, 2, DeliveryCost("0", "EUR")))
        // A cost nobody can convert must not quietly become free.
        assertEquals(null, state.sats(listing, 2, DeliveryCost("5", "SEK")))
        assertEquals(23L, state.sats(listing.copy(price = "9", currency = "TESTSATS"), 2, DeliveryCost("5", "TESTSATS")))
    }
    @Test fun courierBookingBelongsToTheChosenOrganizer() {
        val stop = DeliveryStop("pickup", "Pickup", "Shop", null, null, "pending")
        val order = MarketOrder("id", "buyer", "seller", emptyList(), "", "accepted", 0, 0,
            Shipment(listOf(stop), null, null), false, "sent", null)
        assertTrue(order.canBookCourier("buyer"))
        assertFalse(order.canBookCourier("seller"))
        assertTrue(order.copy(fulfillment = "buyer-courier").canBookCourier("buyer"))
        val pickup = order.copy(fulfillment = "pickup")
        assertFalse(pickup.canBookCourier("buyer"))
        assertFalse(pickup.canBookCourier("seller"))
        val sale = order.copy(fulfillment = "merchant-delivery", shipment = order.shipment.copy(stops = emptyList()))
        assertTrue(sale.canBookCourier("seller"))
        assertFalse(sale.canBookCourier("buyer"))
        assertFalse(sale.canBookCourier("stranger"))
        assertFalse(sale.copy(status = "requested").canBookCourier("seller"))
        assertFalse(sale.copy(pickupAuthorization = PickupAuthorization("courier", "ref")).canBookCourier("seller"))
        assertFalse(sale.copy(deliveryOrderId = "existing").canBookCourier("seller"))
        assertTrue(sale.copy(deliveryOrderId = "existing").courierBooked); assertFalse(sale.courierBooked)
        assertFalse(sale.copy(fulfillment = null).canBookCourier("buyer"))
    }
    @Test fun checkoutOffersFulfillmentAndEscrowOnlyForEligibleGoods() {
        val listing = Listing(id = "seller:desk", author = "seller", title = "Desk", description = "", side = "offer",
            price = "12", currency = "EUR", location = "", category = "Home", imageUrl = null, saved = false, mine = false,
            status = "active", delivery = "sent", relevance = null, relevanceShow = null)
        assertTrue(listing.isGoodsOffer)
        assertFalse(listing.offersOrderEscrow)
        assertFalse(listing.copy(category = " Services ").isGoodsOffer)
        assertFalse(listing.copy(side = "request").isGoodsOffer)
        val goods = listing.copy(escrow = EscrowOffer("goods", null, ""))
        assertTrue(goods.offersOrderEscrow)
        assertFalse(goods.copy(status = "closed").offersOrderEscrow)
        assertFalse(goods.copy(mine = true).offersOrderEscrow)
        assertTrue(goods.copy(category = "Services").isGoodsOffer)
        assertFalse(goods.copy(tags = listOf("passenger")).isGoodsOffer)
    }
}
