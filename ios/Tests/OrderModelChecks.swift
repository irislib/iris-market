import Foundation

/// Synthetic projections only. This executable has no networking, wallet, identity or location access.
@main struct OrderModelChecks {
    static var checks = 0
    static func check(_ value: @autoclosure () throws -> Bool, _ message: String) rethrows {
        checks += 1
        if try !value() { fatalError(message) }
    }
    static func main() throws {
        let source = #"{"id":"order-1","buyer":"buyer","seller":"seller","items":[{"id":"listing","title":"Lamp","price":"12","currency":"EUR","quantity":2}],"note":"Private note","status":"accepted","createdAt":1000,"updatedAt":1100,"shipment":{"stops":[{"id":"stop-1","label":"Pickup","address":"Private address","coordinates":[24.9,60.2],"courierPubkey":"courier","status":"pending"}],"trackingUrl":"https://example.invalid/private","eta":1400,"location":{"coordinates":[24.8,60.1],"at":1180,"courierPubkey":"courier","stopId":"stop-1"}},"archived":false,"role":"seller","sync":"queued","shareTo":"stop-1","live":{"title":"About 6 min away","detail":"1.2 km","map":{"stops":[{"id":"stop-1","label":"Pickup","status":"pending","coordinates":[24.9,60.2]}],"location":{"coordinates":[24.8,60.1],"at":1180}}}}"#
        let decoder = JSONDecoder(); decoder.keyDecodingStrategy = .convertFromSnakeCase
        let order = try decoder.decode(MarketOrder.self, from: Data(source.utf8))
        check(order.createdAt == 1000 && order.shipment.trackingUrl != nil, "Camel-case order fields must decode through the main snapshot decoder")
        check(MarketDeliveryPlace.address("Helsinginkatu 1 A 5", continues: "Helsinginkatu 1") && MarketDeliveryPlace.address("helsinginkatu 1", continues: "Helsinginkatu 1"), "A flat number keeps the map point")
        check(!MarketDeliveryPlace.address("Helsinginkatu 12", continues: "Helsinginkatu 1") && !MarketDeliveryPlace.address("Mannerheimintie 1", continues: "Helsinginkatu 1"), "Another house needs another map point")
        check(!MarketDeliveryPlace.address("Helsinginkatu 1, Kerava", continues: "Helsinginkatu 1") && MarketDeliveryPlace.address("Helsinginkatu 1, Kerava, door code 12", continues: "Helsinginkatu 1, Kerava"), "A town added later needs another map point")
        check(order.items[0].formattedPrice == NativeMoney.amount(12, "EUR"), "Order price formatting")
        check(order.statusLabel == "Accepted" && !order.terminal, "Order status presentation")
        check(MarketOrderList.purchases.contains(order, owner: "buyer"), "Buyer purchases")
        check(MarketOrderList.sales.contains(order, owner: "seller"), "Seller sales")
        check(MarketOrderList.deliveries.contains(order, owner: "courier"), "Courier deliveries")
        check(!MarketOrderList.archived.contains(order, owner: "seller"), "Active order stays out of archive")
        check(!MarketOrderList.deliveries.contains(order, owner: "unrelated"), "Unassigned identity has no courier item")
        check(order.shareTo == "stop-1" && order.live?.title == "About 6 min away" && order.live?.map.location?.at == 1180, "The live delivery and the stop to share for come from the core")
        let mapJSON = String(decoding: try JSONEncoder().encode(order.live?.map), as: UTF8.self)
        check(mapJSON.contains("24.8") && !mapJSON.contains("ourier") && !mapJSON.contains("Private") && !mapJSON.contains("example.invalid") && !mapJSON.contains("order-1"), "Map receives no identities, addresses, order metadata or tracking URL")
        check(!MarketShipment.validCoordinates([181, 60]) && !MarketShipment.validCoordinates([24, .nan]) && !MarketShipment.validCoordinates([24]), "Coordinates are bounded and finite")
        var draft = MarketStopDraft(stop: order.shipment.stops[0])
        let patch = try marketRoutePatch(stops: [draft], tracking: "https://example.invalid/tracking", eta: Date(timeIntervalSince1970: 1500))
        let shipment = patch["shipment"] as! [String: Any]
        let stop = (shipment["stops"] as! [[String: Any]])[0]
        check(stop["courierPubkey"] as? String == "courier" && stop["courier_pubkey"] == nil, "Route wire keys stay camelCase")
        check((stop["coordinates"] as? [Double]) == [24.9, 60.2], "Route coordinates use longitude then latitude")
        check(shipment["location"] == nil, "Route edits never include live location")
        draft.latitude = "NaN"
        do { _ = try draft.projection(); fatalError("Invalid map position accepted") } catch { checks += 1 }
        do { _ = try marketRoutePatch(stops: [], tracking: "https://user:secret@example.invalid", eta: nil); fatalError("Credential-bearing link accepted") } catch { checks += 1 }
        do { _ = try marketRoutePatch(stops: Array(repeating: MarketStopDraft(), count: 13), tracking: "", eta: nil); fatalError("Overlong route accepted") } catch { checks += 1 }
        let cashu = try decoder.decode(CashuPayment.self, from: Data(#"{"token":"synthetic-not-redeemable","amount":"120","mint":"https://mint.example.invalid","unit":"sat","status":"unverified"}"#.utf8))
        check(cashu.formattedAmount == "120 sats" && cashu.mintLabel == "mint.example.invalid" && cashu.status == "unverified", "Cashu card amount and unverified state")
        let testCashu = try decoder.decode(CashuPayment.self, from: Data(#"{"token":"synthetic-not-redeemable","amount":"128","mint":"https://testnut.cashu.space","unit":"sat","status":"unverified"}"#.utf8))
        check(testCashu.formattedAmount == "128 test sats" && testCashu.isTestMoney, "Test tokens must remain separate from real sats")
        let again = try decoder.decode(CashuPayment.self, from: Data(#"{"token":"synthetic-not-redeemable","amount":"120","mint":"https://mint.example.invalid","unit":"sat","status":"again"}"#.utf8))
        check(again.used && again.state(mine: false, refund: true) == "The same code as before, so it holds no new money.", "A repeated code is not new money")
        var checkout = try JSONSerialization.jsonObject(with: Data(source.utf8)) as! [String: Any]
        func product(_ choice: MarketFulfillment?, status: String = "accepted", address: String? = nil, extra: [String: Any] = [:]) throws -> MarketOrder {
            var product = checkout
            product["fulfillment"] = choice?.rawValue
            product["status"] = status
            product["shipment"] = ["stops": address.map { [["id": "p", "label": "Pickup", "address": $0, "status": "pending"]] } ?? []]
            product.merge(extra) { _, updated in updated }
            return try decoder.decode(MarketOrder.self, from: JSONSerialization.data(withJSONObject: product))
        }
        check(order.handoffs == nil, "Previous snapshots decode without a handoff")
        for (kind, action, expected) in [("pickup", "show", "Show pickup code"), ("pickup", "scan", "Scan pickup code"), ("dropoff", "checked", "Drop-off verified on this device")] {
            let handoff = try product(.pickup, extra: ["handoffs": [["kind": kind, "action": action]]])
            check(handoff.handoffs?.first?.buttonLabel == expected, "A handoff exposes only the action projected by the core")
        }
        let dropoff: [String: Any] = ["handoffs": [["kind": "dropoff", "action": "show"]]]
        try check(try product(.merchantDelivery, extra: dropoff).currentHandoffs.isEmpty && product(.merchantDelivery, status: "in-transit", extra: dropoff).currentHandoffs.count == 1, "A drop-off code shows once the order is on its way")
        for (action, scans) in [("scan", true), ("checked", false)] {
            let counter = try product(.pickup, extra: ["pickupReceiptRole": "merchant", "handoffs": [["kind": "pickup", "action": action]]])
            check(counter.scansPickup == scans, "A pickup code is scanned once")
        }
        check(MarketOrderHandoff(kind: "pickup", action: "future").buttonLabel == nil && MarketOrderHandoff(kind: "unknown", action: "show").buttonLabel == nil, "Unknown handoffs expose no actions")
        check(MarketOrderHandoff.passInput("lightning:invoice") == nil && MarketOrderHandoff.passInput("iris-handoff:1:private\nvalue") == nil && MarketOrderHandoff.passInput("iris-handoff:1:" + String(repeating: "a", count: 220)) == nil, "Reject unrelated, multiline and oversized QR input before verification")
        check(order.pickupReceiptRole == nil && order.pickupReceipt == nil && order.previousPickupReceipts == nil, "Existing orders decode without pickup receipts")
        let awaiting = try product(.pickup, extra: ["pickupReceiptRole":"merchant", "pickupReceipt":["state":"awaiting-confirmation", "collectedAt":1200]])
        check(awaiting.pickupReceiptRole == "merchant" && awaiting.pickupReceipt?.collectedAt == 1200 && awaiting.pickupReceipt?.confirmedAt == nil && awaiting.status == "accepted", "Collector acknowledgment leaves the merchant decision open")
        let receipt = try product(.pickup, status: "delivered", extra: ["pickupReceiptRole":"collector", "pickupReceipt":["state":"confirmed", "collectedAt":1200, "confirmedAt":1205]])
        check(receipt.terminal && receipt.pickupReceipt?.confirmedAt == 1205 && receipt.pickupReceipt?.state == "confirmed", "Completed receipts remain available on a closed order")
        let reassigned = try product(.pickup, extra: ["pickupReceiptRole":"observer", "previousPickupReceipts":[["reference":"previous", "collectedAt":1200, "confirmedAt":1205]]])
        check(reassigned.pickupReceipt == nil && reassigned.previousPickupReceipts?.first?.confirmedAt == 1205, "An earlier completed pickup is separate from the active assignment")
        let ack = "iris-handoff:2:pickup:fixture"
        let complete = "iris-pickup-receipt:1:fixture"
        check(MarketOrderHandoff.passInput(ack) == ack && MarketOrderHandoff.receiptInput(ack) == nil, "Only handoff scanning accepts acknowledgments")
        check(MarketOrderHandoff.receiptInput(complete) == complete && MarketOrderHandoff.passInput(complete) == nil && MarketOrderHandoff.receiptInput(complete + String(repeating: "x", count:384)) == nil, "Only receipt scanning accepts a bounded completed receipt")
        let merchantDelivery = try product(.merchantDelivery)
        check(merchantDelivery.canBookMerchantCourier("seller") && !merchantDelivery.canBookMerchantCourier("buyer"), "Only the merchant can book merchant delivery")
        check(!merchantDelivery.canBookBuyerCourier("buyer"), "Merchant delivery never prompts the buyer to book")
        for choice in [MarketFulfillment.buyerCourier, nil] {
            let awaitingPickup = try product(choice, address: " ")
            let pickupShared = try product(choice, address: "Synthetic meeting point")
            check(!awaitingPickup.canBookBuyerCourier("buyer") && pickupShared.canBookBuyerCourier("buyer"), "Buyer or legacy courier needs the seller's pickup address")
            check(!pickupShared.canBookBuyerCourier("courier") && !pickupShared.canBookMerchantCourier("seller"), "Only the selected organizer books")
        }
        check(MarketFulfillment.buyerCourier.rawValue == "buyer-courier" && MarketFulfillment.buyerCourier.checkoutLabel == "I’ll arrange my own delivery" && MarketFulfillment.buyerCourier.label == "Buyer arranges delivery", "Buyer choice and shared order use role-appropriate delivery terms")
        let collected = try product(.pickup, status: "delivered")
        let awaitingCollection = try product(.pickup, status: "in-transit")
        let delivered = try product(nil, status: "delivered")
        check(collected.isPickup && collected.statusLabel == "Collected" && awaitingCollection.statusLabel == "Awaiting collection", "Current and older pickup orders show collection progress")
        check(!delivered.isPickup && delivered.statusLabel == "Delivered", "Legacy delivery completion stays delivered")
        let refunded = try product(.merchantDelivery, status: "delivered", extra: ["nextStep": ["key": "refunded", "yours": false, "title": "Refunded", "detail": ""]])
        check(refunded.statusLabel == "Refunded", "An order whose money came back is not called delivered")
        for (key, label, back) in [("returning-seller", "Refunding", true), ("returning-left", "Refunding", true), ("decided-seller", "Decided", false)] {
            let ended = try product(.merchantDelivery, status: "in-transit", extra: ["nextStep": ["key": key, "yours": false, "title": "", "detail": ""]])
            check(ended.statusLabel == label && ended.isRefunded == back, "The list says how the money ended the order: \(key)")
        }
        let asked = try product(.merchantDelivery, status: "requested"), dropped = try product(.merchantDelivery, status: "cancelled")
        check(MarketOrderHistory.summary([delivered, refunded, asked, dropped]) == MarketOrderHistory.summary([delivered]).replacingOccurrences(of: "1 order", with: "4 orders"), "Totals count only what was agreed and kept")
        check(MarketOrderHistory.csv([refunded], owner: "seller", name: { $0 }).contains(",refunded,"), "The export says which orders were refunded")
        let testPriced = try product(.merchantDelivery, extra: ["items": [["id": "a", "title": "Lamp", "price": "8", "currency": "TESTSAT", "quantity": 3]]])
        check(testPriced.testPriced && !delivered.testPriced, "Only something priced in test money is paid with test money")
        let pickupOrder = try product(.pickup, address: "Synthetic meeting point")
        check(!pickupOrder.canBookBuyerCourier("buyer") && !pickupOrder.canBookMerchantCourier("seller"), "Pickup requires no courier")
        for status in ["requested", "cancelled", "delivered"] {
            let unavailable = try product(.merchantDelivery, status: status)
            check(!unavailable.canBookMerchantCourier("seller"), "Unavailable orders cannot book a courier")
        }
        for extra: [String: Any] in [
            ["deliveryOrderId": "separate-order"], ["pickupAuthorization": ["courierPubkey": "courier", "reference": "ref"]],
            ["shipment": checkout["shipment"]!],
            ["deliveryRequest": ["pickup": ["label": "Pickup", "address": "Here"], "destination": ["label": "Destination", "address": "There"]]]
        ] {
            let allocated = try product(.merchantDelivery, extra: extra)
            check(!allocated.canBookMerchantCourier("seller"), "A service order or an existing courier booking must not be booked again")
            check(allocated.courierBooked == (allocated.deliveryOrderId != nil || allocated.pickupAuthorization != nil || allocated.shipment.stops.contains { $0.courierPubkey != nil }), "The form says when somebody else has the job")
        }
        check(order.escrowTradeId == nil && order.escrowProvider == nil, "Existing direct orders have no escrow")
        var protected = checkout
        protected["escrowTradeId"] = "trade-fixture"
        protected["escrowProvider"] = "provider-fixture"
        let linked = try decoder.decode(MarketOrder.self, from: JSONSerialization.data(withJSONObject: protected))
        var cut = checkout
        cut["unsent"] = [["requestId": "order-payment:a", "orderId": "o", "mint": "https://mint.example", "amount": "24"]]
        let left = try decoder.decode(MarketOrder.self, from: JSONSerialization.data(withJSONObject: cut)).unsent
        check(left?.map(\.requestId) == ["order-payment:a"] && left?.first?.amount == "24", "Money that never arrived can come back")
        check(linked.escrowTradeId == "trade-fixture" && linked.escrowProvider == "provider-fixture", "Checkout keeps the exact trade and provider")
        for (key, waits) in [("check-arrival", true), ("trouble-wait", true), ("cancelled-take-back", true), ("cancelled-unsent", true), ("cancelled-elsewhere", true), ("cancelled-collect", true), ("cancelled", false), ("refunded-buyer", false), ("done-buyer", false)] {
            protected["nextStep"] = ["key": key, "yours": true, "title": "", "detail": ""]
            let stored = try decoder.decode(MarketOrder.self, from: JSONSerialization.data(withJSONObject: protected))
            check(stored.moneyWaits == waits, "Locked money keeps the order in the list: \(key)")
        }
        for (status, key, yours, open) in [("accepted", "job-pickup", true, true), ("cancelled", "cancelled-collect", true, true), ("accepted", "refunded-seller", false, false), ("cancelled", "cancelled-other", false, false), ("delivered", "done-seller", false, false)] {
            let job = try product(.merchantDelivery, status: status, extra: ["nextStep": ["key": key, "yours": yours, "title": "", "detail": ""]])
            check(job.isOpenJob == open, "A job that was cancelled or paid back is history: \(status) \(key)")
        }
        let open: [String: Any] = ["items": [["id": "a", "title": "Fix a bike", "price": "", "currency": "EUR", "quantity": 1]]]
        let isTest: (String) -> Bool = { $0.contains("testnut") }
        let withAmount = open.merging(["payment": ["mint": "https://testnut.cashu.space", "amount": "1500", "unit": "sat", "status": "requested"]]) { $1 }
        let unpriced = try product(.merchantDelivery, extra: open), agreed = try product(.merchantDelivery, extra: withAmount)
        let guarded = try product(.merchantDelivery, extra: open.merging(["escrowTradeId": "t"]) { $1 })
        check(unpriced.headline(isTest) == "Negotiable", "An open price says so until they agree")
        check(agreed.headline(isTest) == 1500.formatted() + " test sats", "An agreed amount replaces an open price")
        let locked = try product(.merchantDelivery, extra: open.merging(["escrowTradeId": "t", "protectedPay": ["mint": "https://testnut.cashu.space", "sats": 20]]) { $1 })
        check(locked.headline(isTest) == "20 test sats", "The amount to lock replaces an open price")
        check(guarded.headline(isTest).isEmpty, "The payment card tells the amount of a protected order")
        var cheaper = try product(.merchantDelivery, extra: ["items": [["id": "a", "title": "Lamp", "price": "35", "currency": "TESTSAT", "quantity": 1]]])
        cheaper.askSats = 35
        check(cheaper.askWorth == nil, "Sats need no second amount")
        let inEuros = try product(.merchantDelivery, extra: ["items": [["id": "a", "title": "Lamp", "price": "5", "currency": "EUR", "quantity": 2]]])
        check(inEuros.askWorth == NativeMoney.amount(10, "EUR"), "A price in euros stands beside the sats it asks for")
        check(cheaper.isLessThanAgreed(20) && !cheaper.isLessThanAgreed(35) && !cheaper.isMoreThanAgreed(35), "Asking for less than agreed is noticed")
        check(["", "12", "18,50", "1 200", "0,125", "18.", ".5", "1200.55"].allSatisfy(NativeMoney.readable) && !["abc12", "1,200", "12€", "-4", "1.200,50", "1,2,3"].contains(where: NativeMoney.readable), "Only prices the market can read are reviewed")
        check(MarketFulfillment.merchantDelivery.label(buyer: false) == "You arrange delivery" && MarketFulfillment.merchantDelivery.label(buyer: true) == "Seller arranges delivery" && MarketFulfillment.buyerCourier.label(buyer: true) == "You arrange delivery", "Each person reads who arranges the delivery")
        checkout["payment"] = ["mint": "https://testnut.cashu.space", "amount": "16", "unit": "sat", "status": "requested"]
        checkout["deliveryRequest"] = ["pickup": ["label": "Shop", "address": "Shop entrance", "coordinates": [24.9, 60.2]], "destination": ["label": "Home", "address": "Private meeting point"], "collection": ["merchant": "seller", "reference": "opaque-reference"]]
        checkout["pickupAuthorization"] = ["courierPubkey": "courier", "reference": "opaque-reference"]
        checkout["sourceOrderId"] = "source-local-only"; checkout["deliveryOrderId"] = "delivery-local-only"
        checkout["display_price"] = ["amount": 13.0, "currency": "USD", "stale": false]
        let decoded = try decoder.decode(MarketOrder.self, from: JSONSerialization.data(withJSONObject: checkout))
        check(decoded.payment?.amount == "16" && decoded.deliveryRequest?.collection?.reference == "opaque-reference", "Separate delivery request and payment decode")
        check(decoded.pickupAuthorization?.courierPubkey == "courier" && decoded.sourceOrderId == "source-local-only" && decoded.deliveryOrderId == "delivery-local-only", "Authorization and local links decode")
        check(decoded.formattedTotal == NativeMoney.amount(24, "EUR") && decoded.formattedTotal != decoded.formattedPrice, "Two €12 units show €24 due rather than a converted unit price")
        check(decoded.displayPrice?.currency == "USD", "Selected display currency is a local order projection")
        // How many people ride goes both ways, and an order from an older app has no number.
        let ride = MarketDeliveryRequest(pickup: MarketDeliveryPlace(label: "Pickup", address: "Station"), destination: MarketDeliveryPlace(label: "Destination", address: "Hotel"), passengers: 3)
        let booking = try ride.projection()
        check(booking["passengers"] as? Int == 3 && ride.people == "3 people" && MarketDeliveryRequest.people(1) == "1 person", "The driver hears how many people are going")
        let riding = try product(.pickup, extra: ["deliveryRequest": booking, "nextStep": ["key": "job-decide", "yours": true, "title": "", "detail": ""]])
        check(riding.deliveryRequest == ride && riding.trip == "3 people · Station → Hotel", "The trip line names the people")
        check(decoded.deliveryRequest?.people == nil, "A parcel, or an older booking, has no people")
        let request = try decoded.deliveryRequest!.projection()
        let privateJSON = String(decoding: try JSONSerialization.data(withJSONObject: request), as: UTF8.self)
        check(!privateJSON.contains("sourceOrderId") && !privateJSON.contains("deliveryOrderId") && !privateJSON.contains("source-local-only"), "Local links never enter delivery request payload")
        do { _ = try MarketDeliveryPlace(label: "Destination").projection(); fatalError("Empty destination accepted") } catch { checks += 1 }
        do { _ = try MarketDeliveryPlace(label: "Destination", address: "Entrance", coordinates: [181, 60]).projection(); fatalError("Invalid destination coordinates accepted") } catch { checks += 1 }
        // Money on the way, and money that comes back.
        let cancelled = try product(.pickup, status: "cancelled", extra: ["nextStep": ["key": "cancelled-return", "yours": true, "title": "", "detail": ""], "moneyMessage": "money", "takenBack": 1, "refunded": "14",
            "paymentTitle": "Money sent back", "cancelQuestion": ["key": "cancel-paid-seller", "yours": true, "title": "Cancel this paid order?", "detail": "You keep it."]])
        check(cancelled.returnsMoney("seller") && !cancelled.returnsMoney("buyer") && cancelled.takenBack == 1 && cancelled.refunded == "14", "Only the seller of a cancelled order sends money back")
        // Couriers and shops are often paid once it has arrived, so only cancelling ends that.
        let unsettled: [String: Any] = ["payment": ["mint": "https://mint.example", "amount": "350", "unit": "sat", "status": "requested"]]
        for status in ["accepted", "in-transit", "delivered"] {
            let unpaid = try product(.merchantDelivery, status: status, extra: unsettled)
            check(unpaid.due("buyer")?.amount == 350 && unpaid.due("seller") == nil, "The buyer can pay an order that is \(status)")
        }
        let called = try product(.merchantDelivery, status: "cancelled", extra: unsettled)
        check(called.due("buyer") == nil, "Nobody pays for a cancelled order")
        let owed = try product(.merchantDelivery, status: "cancelled", extra: ["payment": ["mint": "https://mint.example", "amount": "350", "unit": "sat", "status": "received"], "nextStep": ["key": "cancelled-return-other", "yours": true, "title": "", "detail": ""]])
        check(owed.due("seller")?.amount == 350 && owed.due("buyer") == nil, "The seller of a cancelled order sends the money back")
        let paid = try product(.merchantDelivery, status: "delivered", extra: ["payment": ["mint": "https://mint.example", "amount": "350", "unit": "sat", "status": "received"]])
        check(paid.due("buyer") == nil, "What has been paid is not paid again")
        check(cancelled.paymentTitle == "Money sent back" && cancelled.cancelQuestion?.title == "Cancel this paid order?", "The core words the payment and the question before cancelling")
        check(cancelled.money(in: [("text", nil), ("money", cashu)])?.token == cashu.token && cancelled.money(in: [("other", cashu)]) == nil, "The core names the message that holds the money")
        check(cashu.state(mine: true).hasPrefix("Sent.") && !cashu.used, "A code nobody checked can still be collected")
        let kept = CashuPayment(testOnly: nil, token: "", amount: "1", mint: "", unit: "sat", status: "kept"), gone = CashuPayment(testOnly: nil, token: "", amount: "1", mint: "", unit: "sat", status: "gone")
        check(kept.used && gone.used && kept.state(mine: true) == "You took it back" && kept.state(mine: false) == "In your wallet" && gone.state(mine: true) == "Collected", "A payment message says where the money is")
        // A request above the agreed price is pointed out. Only a price in sats is exact.
        let priced = try product(.pickup, extra: ["askSats": 10_000, "agreedSats": 10_000])
        check(priced.agreedSats == 10_000 && priced.isMoreThanAgreed(11_001) && !priced.isMoreThanAgreed(11_000), "A price in euros leaves room for the rate")
        // Delivery is part of the total.
        let brought = try product(.merchantDelivery, extra: ["deliveryCost": ["price": "4.90", "currency": "EUR"], "display_delivery": ["amount": 5.3, "currency": "USD", "stale": false]])
        check(brought.formattedTotal == NativeMoney.amount(28.9, "EUR") && brought.delivery?.sentence == "Delivery · " + NativeMoney.amount(5.3, "USD"), "Delivery is one line of the total")
        check(MarketOrderHistory.csv([brought], owner: "buyer", name: { $0 }).contains("Purchase,Delivery,1,4.90,EUR,4.9") && MarketOrderHistory.summary([brought]).contains("28"), "Exports and totals count the delivery")
        let free = MarketDeliveryCost(price: "0", currency: "EUR"), lamp = MarketOrderItem(id: "l", title: "Lamp", price: "12", currency: "EUR", quantity: 2)
        check(MarketOrderItem.total([lamp, MarketOrderItem(id: "h", title: "Hat", price: "9", currency: "SATS", quantity: 1), MarketOrderItem(id: "s", title: "Sock", price: "4", currency: "EUR", quantity: 1)]) == NativeMoney.amount(28, "EUR") + " + 9 sats", "Each currency has its own sum")
        check(free.free && free.sentence == "Free delivery" && free.total(lamp, each: nil) == NativeMoney.amount(24, "EUR"), "Free delivery adds nothing")
        check(MarketDeliveryCost(price: "5", currency: "EUR").shown(MarketOrderDisplayPrice(amount: 6, currency: "USD", stale: false)).total(lamp, each: MarketOrderDisplayPrice(amount: 13, currency: "USD", stale: false)) == NativeMoney.amount(32, "USD"), "The checkout total uses the person's own currency when both prices are known in it")
        print("\(checks) native order projection checks passed.")
    }
}
