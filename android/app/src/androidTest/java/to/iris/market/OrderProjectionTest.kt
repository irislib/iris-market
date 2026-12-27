package to.iris.market

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class OrderProjectionTest {
    private fun order() = JSONObject("""{
      "id":"buyer:order","buyer":"buyer","seller":"seller","items":[{"id":"seller:listing","title":"Local delivery","price":"12","currency":"EUR","quantity":2}],
      "note":"Leave at reception","status":"accepted","createdAt":1700000000,"updatedAt":1700000001,
      "shipment":{"stops":[{"id":"pickup","label":"Pickup","address":"Shop","coordinates":[24.94,60.17],"courierPubkey":"courier","status":"pending"}],"eta":1700003600},
      "archived":false,"sync":"queued","role":"courier"
    }""")
    @Test fun distinguishesCurrentAndEarlierPickupReceipts() {
        val base = order()
        val previous = JSONObject().put("reference", "previous").put("collectedAt", 1000).put("confirmedAt", 1005)
        val pending = JSONObject().put("state", "awaiting-confirmation").put("collectedAt", 1100)
        val value = MarketOrder.parse(base.put("pickupReceiptRole", "merchant").put("pickupReceipt", pending)
            .put("previousPickupReceipts", org.json.JSONArray().put(previous)))
        assertEquals("merchant", value.pickupReceiptRole)
        assertEquals(PickupReceipt("awaiting-confirmation", 1100, null), value.pickupReceipt)
        assertEquals(listOf(PreviousPickupReceipt("previous", 1000, 1005)), value.previousPickupReceipts)
        val finished = MarketOrder.parse(base.put("status", "delivered")
            .put("pickupReceipt", pending.put("state", "confirmed").put("confirmedAt", 1110)))
        assertEquals(1110L, finished.pickupReceipt?.confirmedAt)
        assertNull(MarketOrder.parse(order()).pickupReceipt)
    }

    @Test fun parsesSharedCamelCaseOrder() {
        val value = MarketOrder.parse(order())
        assertTrue(value.handoffs.isEmpty())
        assertNull(value.fulfillment)
        assertEquals("merchant-delivery", MarketOrder.parse(order().put("fulfillment", "merchant-delivery")).fulfillment)
        assertEquals("Local delivery", value.title)
        assertEquals(2, value.items.single().quantity)
        assertEquals("Accepted", value.statusLabel)
        assertTrue(value.handlesDelivery("courier"))
        assertFalse(value.handlesDelivery("other"))
        assertNull(value.live); assertNull(value.shareTo)
    }
    @Test fun readsWhatThisPersonDoesNext() {
        val raw = order().put("nextStep", JSONObject("""{"key":"return-decide","yours":true,"title":"Did it come back?","detail":"Say so.","protected":true}"""))
            .put("actions", org.json.JSONArray("""[{"id":"accept","label":"Accept order","primary":true},{"id":"cancel","label":"Cancel order","other":true}]"""))
            .put("held", true).put("askSats", 1200).put("pickupCode", "AB12CD34").put("deliverTo", JSONObject("""{"label":"Delivery","address":"Home 1"}"""))
        val value = MarketOrder.parse(raw)
        assertEquals(OrderNextStep("return-decide", true, "Did it come back?", "Say so.", true), value.openStep)
        assertEquals(listOf(OrderAction("accept", "Accept order", primary = true), OrderAction("cancel", "Cancel order", other = true)), value.actions)
        assertTrue(value.held)
        assertEquals(1200L, value.askSats)
        assertEquals("AB12CD34", value.pickupCode)
        assertEquals("Home 1", value.deliverTo?.address)
        val plain = MarketOrder.parse(order())
        assertNull(plain.nextStep); assertNull(plain.askSats); assertNull(plain.pickupCode); assertNull(plain.deliverTo)
        assertTrue(plain.actions.isEmpty()); assertFalse(plain.held)
    }
    @Test fun snapshotReadsUsedPlacesProviderAndTheNewListing() {
        val state = MarketSnapshot.parse(JSONObject("""{"escrow_default":{"profile":"helper","name":"Helper","notice":"Run by software"},
            "used":{"delivery":{"label":"Delivery","address":"Home 1"},"pickup":{"label":"Pickup","address":"Shop"},"couriers":["courier"]},
            "published":{"id":"seller:new","author":"seller","title":"Chair","photos":["https://example.com/1.jpg","https://example.com/2.jpg"]}}"""))
        assertEquals(EscrowDefault("helper", "Helper", "Run by software"), state.escrowDefault)
        assertEquals("Home 1", state.used.delivery?.address); assertEquals("Shop", state.used.pickup?.address)
        assertEquals(listOf("courier"), state.used.couriers)
        assertEquals("seller:new", state.published?.id); assertEquals(2, state.published?.photos?.size)
        val empty = MarketSnapshot.parse("{}")
        assertNull(empty.escrowDefault); assertNull(empty.published); assertEquals(UsedPlaces(), empty.used)
    }
    @Test fun theNumberOfPeopleGoesBothWays() {
        val ride = OrderDeliveryRequest(OrderDeliveryPlace("Pickup", "Station"), OrderDeliveryPlace("Destination", "Hotel"), passengers = 3)
        assertEquals(ride, OrderDeliveryRequest.parse(ride.json()))
        assertEquals(3, MarketSnapshot.parse(JSONObject().put("used", JSONObject().put("trip", ride.json())).toString()).used.trip?.passengers)
        val parcel = ride.copy(passengers = null)
        assertFalse(parcel.json().has("passengers")); assertNull(OrderDeliveryRequest.parse(parcel.json()).passengers)
    }
    @Test fun readsOnlySupportedHandoffActions() {
        val rows = org.json.JSONArray("""[{"kind":"pickup","action":"checked"},{"kind":"dropoff","action":"show"},{"kind":"return","action":"scan"},{"kind":"pickup","action":"future"}]""")
        assertEquals(listOf(OrderHandoff("pickup","checked"), OrderHandoff("dropoff","show")), MarketOrder.parse(order().put("handoffs", rows)).handoffs)
    }
    @Test fun onlyTheSelectedOrderAndProviderMatchItsInvitation() {
        val direct = MarketOrder.parse(order())
        assertNull(direct.escrowTradeId)
        val linked = MarketOrder.parse(order().put("escrowTradeId", "trade").put("escrowProvider", "provider"))
        val card = EscrowInboxCard("trade", "Local delivery", listOf("buyer", "seller", "provider"),
            "seller:listing", 24, "", "buyer:order")
        assertTrue(card.matches(linked))
        assertFalse(card.copy(id="other").matches(linked))
        assertFalse(card.copy(orderId="buyer:different").matches(linked))
        assertFalse(card.copy(participants=listOf("buyer", "seller", "uninvited")).matches(linked))
    }
    @Test fun aLiveDeliveryComesReadyFromTheCore() {
        val value = MarketOrder.parse(order().put("shareTo", "pickup").put("live", JSONObject("""{"title":"About 6 min away","detail":"1.2 km","map":{"stops":[{"id":"pickup","label":"Pickup","status":"pending","coordinates":[24.94,60.17]}],"location":{"coordinates":[24.95,60.18],"at":1700000000}}}""")))
        assertEquals("pickup", value.shareTo)
        assertEquals("About 6 min away", value.live?.title); assertEquals("1.2 km", value.live?.detail)
        assertTrue(value.mapFirst(false)); assertFalse(value.mapFirst(true))
        assertFalse(value.live!!.map.contains("courier")); assertFalse(value.live!!.map.contains("address"))
    }
    @Test fun cashuPaymentUsesStructuredMetadataWithoutShowingBearerText() {
        val payment = CashuPayment.parse(JSONObject().put("token", "cashuA-test-only").put("amount", "123").put("mint", "https://mint.example").put("unit", "sat").put("status", "unverified"))
        assertEquals("123 sats", payment.displayAmount)
        assertEquals("mint.example", payment.mintLabel)
        assertFalse(payment.displayAmount.contains(payment.token))
    }
    @Test fun snapshotIncludesOrdersAndAuthenticatedMessageOrderLink() {
        val raw = JSONObject().put("orders", org.json.JSONArray().put(order())).put("conversations", org.json.JSONArray().put(JSONObject()
            .put("id", "seller").put("messages", org.json.JSONArray().put(JSONObject().put("id", "message").put("text", "Order accepted").put("mine", false).put("order_id", "buyer:order")))))
        val state = MarketSnapshot.parse(raw.toString())
        assertFalse(state.liveLocationSupported)
        assertTrue(MarketSnapshot.parse(raw.put("live_location_supported", true).toString()).liveLocationSupported)
        assertEquals("buyer:order", state.orders.single().id)
        assertEquals("buyer:order", state.conversations.single().messages.single().orderId)
    }
}
