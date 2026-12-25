import Foundation

/// Authenticated, account-scoped projections from Rust. Presentation never authorizes a wire update.
struct MarketOrder: Decodable, Hashable, Identifiable {
    let id: String
    let buyer: String
    let seller: String
    let items: [MarketOrderItem]
    let note: String
    let status: String
    let createdAt: Int64
    let updatedAt: Int64
    let shipment: MarketShipment
    let archived: Bool
    let role: String?
    let sync: String
    let live: MarketLiveDelivery?
    /// The stop to name when this person shares their own live location.
    let shareTo: String?
    let displayPrice: MarketOrderDisplayPrice?
    /// The agreed total in sats at today's rate, to suggest when asking for payment.
    var askSats: UInt64?
    let escrowTradeId: String?
    let escrowProvider: String?
    let payment: MarketOrderPayment?
    let handoffs: [MarketOrderHandoff]?
    let pickupReceiptRole: String?
    let pickupReceipt: MarketPickupReceipt?
    let previousPickupReceipts: [MarketPreviousPickupReceipt]?
    let fulfillment: String?
    let deliveryRequest: MarketDeliveryRequest?
    let pickupAuthorization: MarketPickupAuthorization?
    let sourceOrderId: String?
    let deliveryOrderId: String?
    /// Another of this person's devices has taken part in this order.
    let otherDevice: Bool?
    /// Who cancelled the order or turned it down.
    var cancelledBy: String? = nil
    /// Where the seller or their courier brings the order. Only the buyer and seller see it.
    let deliverTo: MarketDeliveryPlace?
    let nextStep: MarketNextStep?
    let actions: [MarketOrderAction]?
    /// Protected money is not locked, or is disputed or returned: hand nothing over.
    let held: Bool?
    /// What both people at the counter read aloud when a courier collects.
    let pickupCode: String?
    /// Where to find a code that this device cannot make.
    var codeHint: String? = nil
    private var active: Bool { ["accepted", "in-transit"].contains(status) }
    /// The seller checks the collector's code, until the collector's receipt asks them to confirm instead.
    var scansPickup: Bool {
        pickupReceiptRole == "merchant" && active && pickupReceipt?.state != "confirmed" && !(actions ?? []).contains { $0.id == "confirm-handover" }
    }
    /// Codes that mean something now: a drop-off code only once the order is on its way to that person.
    var currentHandoffs: [MarketOrderHandoff] {
        (handoffs ?? []).filter { $0.kind == "pickup" ? !($0.action == "scan" && pickupReceiptRole == "merchant") && !(deliveryRequest != nil && status != "accepted") : status == "in-transit" }
    }
    var showsPickupReceipt: Bool {
        pickupReceipt != nil || pickupReceiptRole != nil && pickupReceiptRole != "merchant" && active || !(previousPickupReceipts ?? []).isEmpty
    }
    /// A proxied thumbnail of the ordered item from the core.
    let displayImage: String?
    private var canBookCourier: Bool {
        ["accepted", "in-transit"].contains(status) && deliveryRequest == nil && deliveryOrderId == nil && pickupAuthorization == nil && !shipment.stops.contains { $0.courierPubkey != nil }
    }
    func canBookMerchantCourier(_ owner: String) -> Bool {
        owner == seller && fulfillment == MarketFulfillment.merchantDelivery.rawValue && canBookCourier
    }
    func canBookBuyerCourier(_ owner: String) -> Bool {
        owner == buyer && (fulfillment == nil || fulfillment == MarketFulfillment.buyerCourier.rawValue) && canBookCourier
            && shipment.stops.first?.address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    }
    var formattedPrice: String {
        guard let displayPrice, displayPrice.amount.isFinite else { return items.first?.formattedPrice ?? "Negotiable" }
        return NativeMoney.amount(displayPrice.amount, displayPrice.currency) + (displayPrice.stale ? " · older rate" : "")
    }
    /// A basket's sum in its items' own currency, when they share one and have numeric prices.
    var itemsTotal: String? {
        guard items.count > 1, let first = items.first, items.allSatisfy({ $0.currency == first.currency }) else { return nil }
        var sum = Decimal(0)
        for item in items { guard let unit = Decimal(string: item.price) else { return nil }; sum += unit * Decimal(item.quantity) }
        return MarketOrderItem(id: first.id, title: "", price: NSDecimalNumber(decimal: sum).stringValue, currency: first.currency, quantity: 1).formattedPrice
    }
    var formattedTotal: String {
        if items.count == 1, let item = items.first { return item.quantity > 1 ? item.lineFormattedPrice : formattedPrice }
        return itemsTotal ?? (displayPrice == nil ? "See item prices" : formattedPrice)
    }
    var testPriced: Bool { !items.isEmpty && items.allSatisfy { ["TESTSAT", "TESTSATS"].contains($0.currency.uppercased()) } }
    var isPickup: Bool { fulfillment == MarketFulfillment.pickup.rawValue }
    var terminal: Bool { status == "delivered" || status == "cancelled" }
    var title: String { items.map(\.title).filter { !$0.isEmpty }.joined(separator: ", ") }
    var statusLabel: String {
        if nextStep?.key.hasPrefix("refunded") == true { return "Refunded" }
        switch status {
        case "requested": return "Requested"
        case "accepted": return "Accepted"
        case "in-transit": return isPickup ? "Awaiting collection" : "On the way"
        case "delivered": return deliveryRequest != nil ? "Done" : isPickup ? "Collected" : "Delivered"
        case "cancelled": return "Cancelled"
        default: return "Updating"
        }
    }
    /// A courier's job in one line: how far, from where and to where.
    var trip: String? {
        guard deliveryRequest != nil, openStep != nil, let from = shipment.stops.first?.address ?? deliveryRequest?.pickup.address, let to = shipment.stops.last?.address ?? deliveryRequest?.destination.address, !from.isEmpty, !to.isEmpty else { return nil }
        return [status == "requested" ? live?.title : nil, "\(from) → \(to)"].compactMap { $0 }.joined(separator: " · ")
    }
    /// The person on the other side of this order.
    func other(_ owner: String) -> String { seller == owner ? buyer : seller }
    func handlesDelivery(_ owner: String) -> Bool { (seller == owner && deliveryRequest != nil) || shipment.stops.contains { seller == owner || $0.courierPubkey == owner } }
}

/// What this person does or waits for next, worded by the core.
extension MarketOrder {
    /// Protected money is still locked, so the order must not be put away.
    var moneyWaits: Bool { ["check-arrival", "wait-release", "job-release", "job-wait-release", "trouble-tell", "trouble-wait", "return-decide", "return-wait"].contains(nextStep?.key) }
    /// The next move is this person's, so the Orders tab says so.
    var waitsForMe: Bool { !archived && openStep?.yours == true }
    /// A finished order's status already says so.
    var openStep: MarketNextStep? { ["done-buyer", "done-seller", "job-paid", "wait-late-request", "cancelled"].contains(nextStep?.key) ? nil : nextStep }
}
/// Addresses and couriers from this person's own orders, to choose again.
struct MarketUsed: Decodable {
    let delivery: MarketDeliveryPlace?
    let pickup: MarketDeliveryPlace?
    let couriers: [String]
}
struct MarketNextStep: Decodable, Hashable {
    let key: String; let yours: Bool; let title: String; let detail: String
    /// A protected payment's own card already says this.
    let protected: Bool?
}
/// A button the core offers for this order now.
struct MarketOrderAction: Decodable, Hashable, Identifiable {
    let id: String
    let label: String
    let primary: Bool?
    let other: Bool?
}

struct MarketPreviousPickupReceipt: Decodable, Hashable {
    let reference: String
    let collectedAt: Int64
    let confirmedAt: Int64
}

struct MarketPickupReceipt: Decodable, Hashable {
    let state: String
    let collectedAt: Int64
    let confirmedAt: Int64?
}

struct MarketOrderHandoff: Decodable, Hashable, Identifiable {
    let kind: String
    let action: String
    var id: String { kind }
    var codeName: String { kind == "pickup" ? "pickup code" : "drop-off code" }
    var buttonLabel: String? {
        guard ["pickup", "dropoff"].contains(kind) else { return nil }
        switch action {
        case "show": return "Show " + codeName
        case "scan": return "Scan " + codeName
        case "checked": return kind == "pickup" ? "Pickup verified on this device" : "Drop-off verified on this device"
        default: return nil
        }
    }
    static func passInput(_ value: String) -> String? {
        guard value.hasPrefix("iris-handoff:1:") || value.hasPrefix("iris-handoff:2:pickup:") else { return nil }
        return boundedInput(value, limit: 220)
    }
    static func receiptInput(_ value: String) -> String? {
        guard value.hasPrefix("iris-pickup-receipt:1:") else { return nil }
        return boundedInput(value, limit: 384)
    }
    private static func boundedInput(_ value: String, limit: Int) -> String? {
        value.utf8.count <= limit && value.utf8.allSatisfy { (33...126).contains($0) } ? value : nil
    }
}

enum MarketFulfillment: String, CaseIterable {
    case merchantDelivery = "merchant-delivery", pickup, buyerCourier = "buyer-courier"
    var checkoutLabel: String { self == .buyerCourier ? "I’ll arrange my own delivery" : label }
    var checkoutNote: String? {
        switch self {
        case .merchantDelivery: return "Only the seller, and the courier they book, see your address."
        case .buyerCourier: return "Booking here shares your destination with the delivery service. The seller receives the courier’s profile and a pickup reference."
        case .pickup: return nil
        }
    }
    var label: String {
        switch self {
        case .merchantDelivery: return "Seller arranges delivery"
        case .pickup: return "Pickup"
        case .buyerCourier: return "Buyer arranges delivery"
        }
    }
    /// The same, said to the person who does it.
    func label(buyer: Bool) -> String {
        switch self {
        case .merchantDelivery where !buyer, .buyerCourier where buyer: return "You arrange delivery"
        case .pickup: return buyer ? "You pick it up" : "Buyer picks up"
        default: return label
        }
    }
}

struct MarketOrderDisplayPrice: Decodable, Hashable { let amount: Double; let currency: String; let stale: Bool }

struct MarketDeliveryPlace: Codable, Hashable {
    var label: String
    var address: String
    var coordinates: [Double]?
    /// The map did not know the house number, so the point is only near it. Stays on this screen.
    var approximate: Bool?
    init(label: String, address: String = "", coordinates: [Double]? = nil) { self.label = label; self.address = address; self.coordinates = coordinates }
    /// A flat number or a door code describes the same place. “Street 12” is not “Street 1”.
    static func address(_ typed: String, continues named: String) -> Bool {
        let typed = typed.lowercased(), named = named.lowercased()
        // “Street 5” may be in several towns, so a town added later needs a new map point.
        let town = { (text: String) in text.range(of: #",.*\p{L}{3}"#, options: .regularExpression) != nil }
        guard typed.hasPrefix(named), !town(typed) || town(named) else { return false }
        guard let last = named.last, let next = typed.dropFirst(named.count).first else { return true }
        return !(last.isNumber && next.isNumber || last.isLetter && next.isLetter)
    }
    /// The same place under the name other people see, or nothing when no address was given.
    func named(_ label: String) -> MarketDeliveryPlace? {
        address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : MarketDeliveryPlace(label: label, address: address, coordinates: coordinates)
    }
    func projection() throws -> [String: Any] {
        let address = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !address.isEmpty, address.count <= 500, label.count <= 120 else { throw MarketRouteError.message("Enter an address or meeting point.") }
        var result: [String: Any] = ["label": label, "address": address]
        if let coordinates { guard MarketShipment.validCoordinates(coordinates) else { throw MarketRouteError.message("Choose a valid map point.") }; result["coordinates"] = coordinates }
        return result
    }
}
struct MarketDeliveryCollection: Codable, Hashable { let merchant: String; let reference: String }
struct MarketDeliveryRequest: Codable, Hashable {
    let pickup: MarketDeliveryPlace
    let destination: MarketDeliveryPlace
    let collection: MarketDeliveryCollection?
    init(pickup: MarketDeliveryPlace, destination: MarketDeliveryPlace, collection: MarketDeliveryCollection? = nil) { self.pickup = pickup; self.destination = destination; self.collection = collection }
    func projection() throws -> [String: Any] { var value: [String: Any] = ["pickup": try pickup.projection(), "destination": try destination.projection()]; if let collection { value["collection"] = ["merchant": collection.merchant, "reference": collection.reference] }; return value }
}
struct MarketOrderPayment: Codable, Hashable { let mint: String; let amount: String; let unit: String; let status: String }
struct MarketPickupAuthorization: Codable, Hashable { let courierPubkey: String; let reference: String }

struct MarketOrderItem: Decodable, Hashable, Identifiable {
    let id: String
    let title: String
    let price: String
    let currency: String
    let quantity: Int
    /// The exact signed listing revision, when the order recorded one.
    var eventId: String? = nil
    var formattedPrice: String {
        guard !price.isEmpty else { return "Negotiable" }
        if ["TESTSAT", "TESTSATS"].contains(currency.uppercased()) { return price + " test sats" }
        if Decimal(string: price) == 0 { return "Free" }
        guard let amount = Double(price), amount.isFinite else { return price + " " + currency }
        return NativeMoney.amount(amount, currency)
    }
    /// The price of this line: unit price times count.
    var lineFormattedPrice: String {
        guard quantity > 1, let unit = Decimal(string: price) else { return formattedPrice }
        return MarketOrderItem(id: id, title: title, price: NSDecimalNumber(decimal: unit * Decimal(quantity)).stringValue, currency: currency, quantity: 1).formattedPrice
    }
}

struct MarketShipment: Codable, Hashable {
    var stops: [MarketShipmentStop]
    var trackingUrl: String?
    var eta: Int64?
    var trackingLink: URL? {
        guard let trackingUrl, let url = URL(string: trackingUrl), url.scheme == "https", url.host != nil, url.user == nil, url.password == nil else { return nil }
        return url
    }
    static func validCoordinates(_ value: [Double]?) -> Bool {
        guard let value, value.count == 2 else { return false }
        return value.allSatisfy(\.isFinite) && abs(value[0]) <= 180 && abs(value[1]) <= 90
    }
}

/// A delivery under way, worded by the core.
struct MarketLiveDelivery: Decodable, Hashable {
    let map: MarketLiveMap
    let title: String?
    let detail: String?
}
/// Everything the separate map page may know: no address, person, order or tracking link.
struct MarketLiveMap: Codable, Hashable {
    struct Stop: Codable, Hashable { let id: String; let label: String; let status: String; var coordinates: [Double]? }
    struct Location: Codable, Hashable { let coordinates: [Double]; let at: Int64 }
    let stops: [Stop]
    var location: Location?
}

struct MarketShipmentStop: Codable, Hashable, Identifiable {
    var id: String
    var label: String
    var address: String
    var coordinates: [Double]?
    var courierPubkey: String?
    var status: String
    var statusLabel: String { status == "completed" ? "Completed" : status == "arrived" ? "Arrived" : "Upcoming" }
}

struct CashuPayment: Decodable, Hashable {
    let testOnly: Bool?
    let token: String
    let amount: String
    let mint: String
    let unit: String
    let status: String
    var isTestMoney: Bool { testOnly == true || ["testnut.cashu.space", "nofees.testnut.cashu.space"].contains(URL(string: mint)?.host ?? "") }
    var formattedAmount: String { amount + " " + (["sat", "sats"].contains(unit.lowercased()) ? (isTestMoney ? "test sats" : "sats") : unit.uppercased()) }
    var mintLabel: String { URL(string: mint)?.host ?? "Mint" }
}

enum MarketOrderList: String, CaseIterable {
    case purchases = "Purchases", sales = "Sales", deliveries = "Transport", escrow = "Escrow jobs", archived = "Archived"
    func contains(_ order: MarketOrder, owner: String) -> Bool {
        if self == .archived { return order.archived }
        guard !order.archived else { return false }
        switch self {
        case .purchases: return order.buyer == owner
        // A courier's jobs are not among the things they sell.
        case .sales: return order.seller == owner && order.deliveryRequest == nil
        case .deliveries: return order.seller == owner && order.deliveryRequest != nil || order.shipment.stops.contains { $0.courierPubkey == owner }
        case .escrow, .archived: return false
        }
    }
}

struct MarketStopDraft: Identifiable {
    var id: String
    var label: String
    var address: String
    var latitude: String
    var longitude: String
    var courier: String
    var status: String
    init(stop: MarketShipmentStop? = nil) {
        id = stop?.id ?? UUID().uuidString.lowercased()
        label = stop?.label ?? ""; address = stop?.address ?? ""
        latitude = stop?.coordinates.flatMap { $0.count == 2 ? String($0[1]) : nil } ?? ""
        longitude = stop?.coordinates.flatMap { $0.count == 2 ? String($0[0]) : nil } ?? ""
        courier = stop?.courierPubkey ?? ""; status = stop?.status ?? "pending"
    }
    func projection() throws -> [String: Any] {
        let lat = latitude.trimmingCharacters(in: .whitespacesAndNewlines), lon = longitude.trimmingCharacters(in: .whitespacesAndNewlines)
        guard label.count <= 120, address.count <= 500 else { throw MarketRouteError.message("Use a shorter stop name or address.") }
        var result: [String: Any] = ["id": id, "label": label.trimmingCharacters(in: .whitespacesAndNewlines), "address": address.trimmingCharacters(in: .whitespacesAndNewlines), "status": status]
        if !lat.isEmpty || !lon.isEmpty {
            guard let y = Double(lat), let x = Double(lon), MarketShipment.validCoordinates([x, y]) else { throw MarketRouteError.message("Enter a valid latitude and longitude for each mapped stop.") }
            result["coordinates"] = [x, y]
        }
        if !courier.isEmpty { result["courierPubkey"] = courier }
        return result
    }
}

enum MarketRouteError: LocalizedError {
    case message(String)
    var errorDescription: String? { switch self { case .message(let text): return text } }
}

func marketRoutePatch(stops: [MarketStopDraft], tracking: String, eta: Date?) throws -> [String: Any] {
    guard stops.count <= 12 else { throw MarketRouteError.message("Use up to 12 delivery stops.") }
    var shipment: [String: Any] = ["stops": try stops.map { try $0.projection() }]
    let tracking = tracking.trimmingCharacters(in: .whitespacesAndNewlines)
    if !tracking.isEmpty {
        guard tracking.count <= 2048, let url = URL(string: tracking), url.scheme == "https", let host = url.host, !host.isEmpty, url.user == nil, url.password == nil else { throw MarketRouteError.message("Use a secure tracking link.") }
        shipment["trackingUrl"] = url.absoluteString
    }
    if let eta {
        let seconds = eta.timeIntervalSince1970
        guard seconds.isFinite, seconds >= 0, seconds <= 9_007_199_254_740_991 else { throw MarketRouteError.message("Choose a valid arrival time.") }
        shipment["eta"] = Int64(seconds)
    }
    return ["shipment": shipment]
}

/// History filters, totals and CSV export for the order lists.
enum MarketOrderPeriod: String, CaseIterable, Identifiable {
    case all = "All time", days30 = "Last 30 days", year = "This year", lastYear = "Last year"
    var id: String { rawValue }
    func includes(_ createdAt: Int64, now: Date = Date()) -> Bool {
        let date = Date(timeIntervalSince1970: TimeInterval(createdAt)), calendar = Calendar.current
        switch self {
        case .all: return true
        case .days30: return date >= now.addingTimeInterval(-30 * 86400)
        case .year: return calendar.component(.year, from: date) == calendar.component(.year, from: now)
        case .lastYear: return calendar.component(.year, from: date) == calendar.component(.year, from: now) - 1
        }
    }
}
enum MarketOrderHistory {
    /// Totals in each listing's own currency; cancelled orders and negotiable prices are left out.
    static func summary(_ orders: [MarketOrder]) -> String {
        var totals: [String: Double] = [:]
        for order in orders where order.status != "cancelled" {
            for item in order.items { if let price = Double(item.price), price.isFinite { totals[item.currency, default: 0] += price * Double(item.quantity) } }
        }
        let format = NumberFormatter(); format.numberStyle = .decimal; format.maximumFractionDigits = 2
        func unit(_ currency: String) -> String { ["TESTSAT", "TESTSATS"].contains(currency.uppercased()) ? "test sats" : ["SAT", "SATS"].contains(currency.uppercased()) ? "sats" : currency }
        let amounts = totals.keys.sorted().map { (format.string(from: NSNumber(value: totals[$0]!)) ?? "") + " " + unit($0) }
        return (["\(orders.count) \(orders.count == 1 ? "order" : "orders")"] + amounts).joined(separator: " · ")
    }
    /// A spreadsheet-safe CSV, one row per item; formula-like text stays text.
    static func csv(_ orders: [MarketOrder], owner: String, name: (String) -> String) -> String {
        func cell(_ value: String) -> String {
            let formula = value.first.map { "=+-@\t".contains($0) } ?? false
            guard formula || value.contains(where: { ",\"\n\r".contains($0) }) else { return value }
            return "\"" + (formula ? "'" : "") + value.replacingOccurrences(of: "\"", with: "\"\"") + "\""
        }
        let day = DateFormatter(); day.dateFormat = "yyyy-MM-dd"; day.timeZone = TimeZone(identifier: "UTC")
        var rows = [["Date", "Order", "Type", "Item", "Quantity", "Unit price", "Currency", "Total", "Status", "Other person", "Other person ID", "Listing", "Listing revision"]]
        for order in orders {
            let sale = order.seller == owner, other = sale ? order.buyer : order.seller
            for item in order.items {
                let total = Double(item.price).map { String(format: "%g", $0 * Double(item.quantity)) } ?? ""
                rows.append([day.string(from: Date(timeIntervalSince1970: TimeInterval(order.createdAt))), order.id, sale ? "Sale" : "Purchase", item.title, String(item.quantity), item.price, item.currency, total, order.status, name(other), other, item.id, item.eventId ?? ""])
            }
        }
        return rows.map { $0.map(cell).joined(separator: ",") }.joined(separator: "\r\n") + "\r\n"
    }
}
