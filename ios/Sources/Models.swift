import Foundation

struct SearchDiscoveryStatus: Decodable { let loading: Bool; let hasMore: Bool }

struct MarketSnapshot: Decodable {
    var chatRetention: MarketRetention? = nil
    var publicKey: String = ""
    var canSign = false
    var privateMatching: PrivateMatchInbox?
    var messagingReady = false
    /// Set while this profile is also signed in on other devices.
    var deviceHistory: DeviceHistory? = nil
    /// Only for a profile with twelve words.
    var serverCopy: ServerCopy? = nil
    var needsChatDeviceApproval: Bool?
    var approvingChatDevice: Bool?
    var liveLocationSupported = false
    var demo: Bool = false
    var status: String = "Opening your market…"
    var error: String?
    var query: String = ""
    var side: String = "offer"
    var aiSearch = false
    var searchDiscovery: SearchDiscoveryStatus?
    var searchGeneration: UInt64?
    var relatedSearchTerms: [String]?
    var networkOnly: Bool?
    var feedOrder: UInt64?
    var showAllResults: Bool?
    var searchPlanTags: [String]?
    var searchPlanPending: Bool?
    var sort = "suggested"
    var people: [String: MarketPerson] = [:]
    var profile: PublicMarketProfile?
    var profileListings: ProfileListingPage?
    var listingVariations: MarketListingVariations? = nil
    var localCuration: LocalCurationBatch?
    var graphContextLoaded = false
    var personalHome: PersonalHomeSummary? = nil
    var revision: UInt64 = 0
    var listings: [MarketListing] = []
    var savedCount: Int = 0
    var savedListings: [MarketListing]?
    /// This device's basket, one group per seller.
    var basket: [MarketBasketGroup]?
    /// Listings somebody has open or in the basket that nobody can order any more.
    var gone: [MarketGoneListing]?
    /// Listings somebody has open that the current filters keep out of `listings`.
    var opened: [MarketListing]?
    var goneFromBasket: [MarketGoneListing] { (gone ?? []).filter(\.inBasket) }
    var aiTestResult: NativeAITestResult?
    var aiMessage: String?
    var aiConfigured: Bool?
    var profileNameRequired: Bool?
    var settings: MarketSettings = .init()
    var satsDisplayPrice: MarketDisplayPrice?
    var supportedCurrencies: [String]?
    var tradeSteps: [EscrowInboxRow]?
    /// The escrow provider suggested at checkout, once one is configured.
    var escrowDefault: EscrowDefault? = nil
    var used: MarketUsed? = nil
    var conversations: [MarketConversation] = []
    var orders: [MarketOrder] = []
    var invite: String?
    static let empty = MarketSnapshot()
}

struct EscrowDefault: Decodable, Hashable { let profile: String; let name: String; let notice: String }

struct EscrowInboxRow: Decodable {
    struct Step: Decodable {
        struct Deal: Decodable { let title: String?, taker: String?, buyer: String?, seller: String?, provider: String?, listingId: String?, orderId: String?, mint: String?; let sats: UInt64? }
        let tradeId: String, action: String, deal: Deal?, outcome: String?, needs: String?, awaits: String?
        private enum CodingKeys: String, CodingKey { case tradeId, action, deal, outcome, needs, awaits }
        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            tradeId = try values.decode(String.self, forKey: .tradeId)
            action = try values.decode(String.self, forKey: .action)
            deal = try? values.decode(Deal.self, forKey: .deal)
            outcome = try? values.decode(String.self, forKey: .outcome)
            needs = try? values.decode(String.self, forKey: .needs)
            awaits = try? values.decode(String.self, forKey: .awaits)
        }
    }
    let mine: Bool, peer: String, step: Step
}

/// Trades this person has opened since their money was locked.
enum SeenTurns {
    private static let key = "market.tradeTurns"
    private static let lock = NSLock()
    private static var cachedList: [String]?
    private static var cachedSet: Set<String>?

    private static func loadLocked() -> ([String], Set<String>) {
        if let list = cachedList, let set = cachedSet { return (list, set) }
        let list = UserDefaults.standard.stringArray(forKey: key) ?? []
        let set = Set(list)
        cachedList = list
        cachedSet = set
        return (list, set)
    }

    static var ids: [String] {
        lock.lock(); defer { lock.unlock() }
        return loadLocked().0
    }

    static var idSet: Set<String> {
        lock.lock(); defer { lock.unlock() }
        return loadLocked().1
    }

    static func contains(_ id: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return loadLocked().1.contains(id)
    }

    static func add(_ id: String) {
        lock.lock()
        let (existing, _) = loadLocked()
        let updated = Array((existing.filter { $0 != id } + [id]).suffix(64))
        cachedList = updated
        cachedSet = Set(updated)
        lock.unlock()
        UserDefaults.standard.set(updated, forKey: key)
    }
}

struct EscrowCard: Identifiable {
    let id: String
    let deal: EscrowInboxRow.Step.Deal
    let joined: Bool
    let status: String
    /// What it waits for this person to do: "pay", "deliver" or answer a "return".
    var needs: String?
    /// Whom it waits for otherwise: "buyer", "seller" or "provider". "locked" and "settling" tell where its money is.
    var awaits: String?
    var past: Bool { ["Payment released", "Payment refunded", "Declined"].contains(status) }
    /// A job this provider has to answer or settle.
    var needsProvider: Bool { status == "Help requested" || unanswered }
    var unanswered: Bool { !joined && !past }
    /// What a protected payment without an order says about itself in the inbox.
    func standing(for me: String?, name: (String?) -> String?) -> String {
        if unanswered { return "Accept or decline" }
        return ["pay": "Your turn to pay", "deliver": "Money locked, your turn", "return": "They want their money back"][needs ?? ""] ?? progress(for: me, name: name)
    }
    /// Whom everybody waits for, or where the money is.
    func progress(for me: String?, name: (String?) -> String?) -> String {
        switch awaits {
        case "locked": return deal.buyer == me ? "Money locked until you release it" : "Money locked"
        case "settling": return "Money on its way"
        default: return name(["buyer": deal.buyer, "seller": deal.seller, "provider": deal.provider][awaits ?? ""] ?? nil).map { "Waiting for " + $0 } ?? status
        }
    }
    /// It waits for this person. Handing something over leaves no trace here, so that turn counts only until it has been seen.
    func waits(seen: [String]) -> Bool { unanswered || needs != nil && !(needs == "deliver" && seen.contains(id)) }
    var rowID: String { [id, status, String(joined)].joined(separator: "|") }
    func matches(_ order: MarketOrder) -> Bool {
        id == order.escrowTradeId && deal.orderId == order.id && deal.provider == order.escrowProvider &&
            deal.buyer == order.buyer && deal.seller == order.seller && deal.listingId == order.items.first?.id
    }
}

extension MarketSnapshot {
    /// Trades this person settles for others, the ones that need them first.
    var escrowJobs: [EscrowCard] {
        let cards = escrowCards.filter { $0.deal.provider == publicKey }
        return cards.filter(\.needsProvider) + cards.filter { !$0.needsProvider }
    }
    /// This person already has a listing where people find them as a provider.
    var offersTransport: Bool { listings.contains { $0.mine && $0.status == "active" && $0.side == "offer" && $0.transportType != nil } }
    var offersEscrow: Bool { listings.contains { $0.mine && $0.tags?.contains("escrow-provider") == true } }
    /// How many orders and escrow jobs wait for this person.
    /// Conversations whose newest message from the other person has not been opened.
    var unreadThreads: Int {
        conversations.reduce(0) { count, conversation in
            var latestUnread: [String: Bool] = [:]
            for message in conversation.messages where !message.mine && (message.unread == true || message.cashu?.collected != true) {
                latestUnread[message.threadKey] = (message.unread == true)
            }
            return count + latestUnread.values.reduce(0) { $0 + ($1 ? 1 : 0) }
        }
    }
    /// Protected payments that belong to no order. Orders and Escrow jobs already show their own.
    var unorderedTrades: [EscrowCard] {
        let ordered = Set(orders.compactMap(\.escrowTradeId))
        return escrowCards.filter { !ordered.contains($0.id) }
    }
    /// How many of them wait for this person.
    var tradesWaiting: Int {
        let seen = SeenTurns.ids
        return unorderedTrades.filter { $0.deal.provider != publicKey && $0.waits(seen: seen) }.count
    }
    var waitingForMe: Int { orders.filter(\.waitsForMe).count + escrowJobs.filter(\.needsProvider).count }
    var escrowCards: [EscrowCard] {
        let rows = tradeSteps ?? []
        // Whoever sent the invitation is in, also while the rest of it still has to go out.
        let joined = Set(rows.filter { $0.mine && ["join", "invite"].contains($0.step.action) }.map { $0.step.tradeId })
        // An order in Orders keeps its payment usable whatever the setting says.
        let linked = Set(orders.compactMap(\.escrowTradeId))
        var seen = Set<String>()
        return rows.reversed().compactMap { row in
            let id = row.step.tradeId
            guard (settings.escrowUi || joined.contains(id) || linked.contains(id)), row.step.action == "invite", let deal = row.step.deal,
                  deal.taker == (row.mine ? publicKey : row.peer), [deal.buyer, deal.seller, deal.provider].contains(publicKey),
                  seen.insert(id).inserted else { return nil }
            let status: String
            switch row.step.outcome {
            case "release": status = "Payment released"
            case "refund": status = "Payment refunded"
            case "declined": status = "Declined"
            case "disputed": status = "Help requested"
            default: status = joined.contains(id) ? "In progress" : "Invitation"
            }
            return EscrowCard(id: id, deal: deal, joined: joined.contains(id), status: status, needs: row.step.needs, awaits: row.step.awaits)
        }
    }
}

struct MarketListing: Decodable, Identifiable, Hashable {
    let id: String
    let author: String
    let title: String
    let description: String
    struct EscrowOffer: Decodable, Hashable {
        let trade: String
        let sats: UInt64?
        let method: String?
        var bitcoinTerms: String? {
            guard trade == "bitcoin_fiat", let sats, let method else { return nil }
            return "\(sats.formatted()) sats · " + (method == "cash" ? "Cash in person" : "Bank transfer")
        }
    }
    struct ExternalOrder: Decodable, Hashable {
        let platform: String
        let amounts: [String]
        let methods: String
        let link: String
    }
    var externalOrder: ExternalOrder? = nil
    var isBitcoinOffer: Bool { externalOrder != nil || escrow?.trade == "bitcoin_fiat" }
    private let categoryKey: String
    let transportType: NativeTransportType?
    let isTransportService: Bool
    var offersOrderEscrow: Bool {
        side == "offer" && !mine && status == "active" && (expiresAt ?? .max) > Int64(Date().timeIntervalSince1970)
            && externalOrder == nil && escrow?.trade == "goods"
    }
    /// What protected payment means for whoever looks at this listing, its owner included.
    var protection: String? {
        if !mine { return offersOrderEscrow ? "Your money stays locked until \(isTransportService ? "the job is done" : "you have your order")." : nil }
        guard status == "active", externalOrder == nil, escrow?.trade == "goods" else { return nil }
        if side == "request" { return "Your money stays locked until \(isTransportService ? "the job is done" : "you have your order")." }
        return isTransportService ? "The customer’s money is locked before you start." : "The buyer’s money is locked before you hand anything over."
    }
    var hasGoodsFulfillment: Bool {
        side == "offer" && !isBitcoinOffer && !isTransportService && (escrow?.trade == "goods" || !["service", "services", "work", "digital"].contains(categoryKey))
    }
    var reviewAddress: String { isBitcoinOffer ? id : "30402:" + id }
    var escrow: EscrowOffer? = nil
    let side: String
    let price: String
    let currency: String
    let location: String
    let category: String
    var tags: [String]? = nil
    let imageUrl: String?
    /// More photos, shown after `imageUrl`.
    var photos: [String]? = nil
    let createdAt: Int64
    let expiresAt: Int64?
    let status: String
    let saved: Bool
    let mine: Bool
    let delivery: String
    let coordinates: [Double]?
    let serviceAreas: MarketServiceAreas?
    let displayPrice: MarketDisplayPrice?
    /// What the seller charges to bring an order. Nil means the two of them agree on it.
    var deliveryCost: MarketDeliveryCost? = nil
    var displayDelivery: MarketOrderDisplayPrice? = nil
    var deliveryCharge: MarketDeliveryCost? { hasGoodsFulfillment ? deliveryCost?.shown(displayDelivery) : nil }
    /// What the seller asks for, to notice when that changes under somebody who is about to order.
    var asks: [String?] { [price, currency, deliveryCost?.price, deliveryCost?.currency] }
    let relevance: Relevance?
    var directMatch: Bool? = nil
    var isVariable: Bool? = nil
    var variationOf: String? = nil
    var specs: [MarketListingSpec]? = nil
    private enum CodingKeys: String, CodingKey {
        case id, author, title, description, externalOrder, escrow, side, price, currency, location, category, tags,
             imageUrl, photos, createdAt, expiresAt, status, saved, mine, delivery, coordinates, serviceAreas,
             displayPrice, deliveryCost, displayDelivery, relevance, directMatch, isVariable, variationOf, specs
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        author = try c.decode(String.self, forKey: .author)
        title = try c.decode(String.self, forKey: .title)
        description = try c.decode(String.self, forKey: .description)
        externalOrder = try c.decodeIfPresent(ExternalOrder.self, forKey: .externalOrder)
        escrow = try c.decodeIfPresent(EscrowOffer.self, forKey: .escrow)
        side = try c.decode(String.self, forKey: .side)
        price = try c.decode(String.self, forKey: .price)
        currency = try c.decode(String.self, forKey: .currency)
        location = try c.decode(String.self, forKey: .location)
        category = try c.decode(String.self, forKey: .category)
        tags = try c.decodeIfPresent([String].self, forKey: .tags)
        imageUrl = try c.decodeIfPresent(String.self, forKey: .imageUrl)
        photos = try c.decodeIfPresent([String].self, forKey: .photos)
        createdAt = try c.decode(Int64.self, forKey: .createdAt)
        expiresAt = try c.decodeIfPresent(Int64.self, forKey: .expiresAt)
        status = try c.decode(String.self, forKey: .status)
        saved = try c.decode(Bool.self, forKey: .saved)
        mine = try c.decode(Bool.self, forKey: .mine)
        delivery = try c.decode(String.self, forKey: .delivery)
        coordinates = try c.decodeIfPresent([Double].self, forKey: .coordinates)
        serviceAreas = try c.decodeIfPresent(MarketServiceAreas.self, forKey: .serviceAreas)
        displayPrice = try c.decodeIfPresent(MarketDisplayPrice.self, forKey: .displayPrice)
        deliveryCost = try c.decodeIfPresent(MarketDeliveryCost.self, forKey: .deliveryCost)
        displayDelivery = try c.decodeIfPresent(MarketOrderDisplayPrice.self, forKey: .displayDelivery)
        relevance = try c.decodeIfPresent(Relevance.self, forKey: .relevance)
        directMatch = try c.decodeIfPresent(Bool.self, forKey: .directMatch)
        isVariable = try c.decodeIfPresent(Bool.self, forKey: .isVariable)
        variationOf = try c.decodeIfPresent(String.self, forKey: .variationOf)
        specs = try c.decodeIfPresent([MarketListingSpec].self, forKey: .specs)
        let normalizedCategory = category.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let classified = NativeTransportType.classify(tags ?? [])
        categoryKey = normalizedCategory
        transportType = classified
        isTransportService = normalizedCategory == "transport" || classified != nil
    }
    var variationGroupID: String? { variationOf ?? (isVariable == true ? id : nil) }
    var matchesSearch: Bool { externalOrder != nil || relevance?.show == true }
    var justPosted: Bool { mine && createdAt > Int64(Date().timeIntervalSince1970) - 600 }
    struct Relevance: Decodable, Hashable { let show: Bool; let reason: String; var score: Double? = nil; var unavailable: Bool? = nil }
    var localSearchRevision: String {
        var revision = Hasher()
        for value in [title, description, side, price, currency, location, category] { revision.combine(value) }
        revision.combine(tags)
        return "\(id)|\(createdAt)|\(revision.finalize())"
    }
    /// Location words, or a note that the listing has a map area without words.
    /// The kind of thing it is, as the listing page names it.
    var kindLabel: String { categoryKey == "transport" ? transportType?.offer ?? category : category }
    /// A trip or a request is as good as the person behind it, so their reviews say more than reviews of the listing.
    var aboutPerson: Bool { side == "request" || isTransportService }
    var placeLabel: String { location.isEmpty ? (coordinates != nil || serviceAreas != nil ? "On the map" : "Anywhere") : location }
    var formattedPrice: String {
        if let order = externalOrder { return order.amounts.joined(separator: "–") + " " + currency }
        if isBitcoinOffer { return "\(price) \(currency)" }
        guard !price.isEmpty else { return side == "request" ? "Make an offer" : "Negotiable" }
        guard let amount = displayPrice?.amount ?? Double(price), amount.isFinite else { return "\(price) \(currency)" }
        if amount == 0 { return "Free" }
        return (displayPrice ?? MarketDisplayPrice(amount: amount, currency: currency, approximate: false, source: nil, updatedAt: nil, stale: false)).formatted
    }
}

struct MarketVariationChoice: Decodable, Hashable, Identifiable {
    let listing: MarketListing
    let label: String
    var id: String { listing.id }
}

struct MarketListingVariations: Decodable, Hashable {
    let activeId: String
    let groupId: String
    let loading: Bool
    let choices: [MarketVariationChoice]
    let axes: [MarketVariationAxis]
    func listing(for id: String) -> MarketListing? {
        choices.first { $0.listing.id == id }?.listing
    }
}

struct MarketDisplayPrice: Decodable, Hashable {
    let amount: Double
    let currency: String
    let approximate: Bool
    let source: String?
    let updatedAt: Int64?
    let stale: Bool
    var formatted: String {
        NativeMoney.amount(amount, currency) + (stale ? " · older rate" : "")
    }
}

struct MarketGoneListing: Decodable, Hashable, Identifiable {
    let id: String; let title: String; let inBasket: Bool
}

/// One basket line: a listing, its count and the line total.
struct MarketBasketLine: Decodable, Hashable, Identifiable {
    let listing: MarketListing
    let quantity: Int
    let total: MarketDisplayPrice?
    var id: String { listing.id }
    var offersEscrowCheckout: Bool { listing.offersOrderEscrow && !listing.isTransportService }
    var formattedTotal: String { total?.formatted ?? listing.formattedPrice }
}

/// One seller's basket lines; requesting them makes one order.
struct MarketBasketGroup: Decodable, Hashable, Identifiable {
    let seller: String
    let items: [MarketBasketLine]
    let total: MarketDisplayPrice?
    /// What the seller charges to bring all of it, and the sum with that.
    var deliveryCost: MarketDeliveryCost? = nil
    var displayDelivery: MarketOrderDisplayPrice? = nil
    var deliveredTotal: MarketDisplayPrice? = nil
    var deliveryCharge: MarketDeliveryCost? { deliveryCost?.shown(displayDelivery) }
    var id: String { seller }
    var count: Int { items.reduce(0) { $0 + $1.quantity } }
}

/// Public, signed coverage geometry. This projection has no identity or private shipment fields.
struct MarketServiceAreas: Codable, Hashable {
    let pickup: MarketAreaGeometry
    let destination: MarketAreaGeometry
}
enum MarketAreaGeometry: Codable, Hashable {
    case polygon([[[Double]]])
    case multiPolygon([[[[Double]]]])
    private enum CodingKeys: String, CodingKey { case type, coordinates }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        switch try values.decode(String.self, forKey: .type) {
        case "Polygon": self = .polygon(try values.decode([[[Double]]].self, forKey: .coordinates))
        case "MultiPolygon": self = .multiPolygon(try values.decode([[[[Double]]]].self, forKey: .coordinates))
        default: throw DecodingError.dataCorruptedError(forKey: .type, in: values, debugDescription: "Invalid service area")
        }
    }
    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .polygon(let rings): try values.encode("Polygon", forKey: .type); try values.encode(rings, forKey: .coordinates)
        case .multiPolygon(let polygons): try values.encode("MultiPolygon", forKey: .type); try values.encode(polygons, forKey: .coordinates)
        }
    }
}

struct MarketSettings: Codable, Equatable {
    var relays: [String] = ["wss://temp.iris.to", "wss://vault.iris.to", "wss://relay.damus.io", "wss://relay.snort.social", "wss://relay.primal.net", "wss://nos.lol"]
    var ai: AISettings = .init()
    var imageProxy: ImageProxySettings = .init()
    var currency = "USD"
    var currencyInitialized = true
    var sendDeliveryReceipts = true
    var sendReadReceipts = true
    var personalizeHome = true
    var escrowUi = false
    init() {}
    private enum CodingKeys: String, CodingKey { case relays, ai, imageProxy, currency, currencyInitialized, sendDeliveryReceipts, sendReadReceipts, personalizeHome, escrowUi }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        relays = try values.decodeIfPresent([String].self, forKey: .relays) ?? relays
        ai = try values.decodeIfPresent(AISettings.self, forKey: .ai) ?? ai
        imageProxy = try values.decodeIfPresent(ImageProxySettings.self, forKey: .imageProxy) ?? imageProxy
        currency = try values.decodeIfPresent(String.self, forKey: .currency) ?? currency
        currencyInitialized = try values.decodeIfPresent(Bool.self, forKey: .currencyInitialized) ?? true
        sendDeliveryReceipts = try values.decodeIfPresent(Bool.self, forKey: .sendDeliveryReceipts) ?? true
        personalizeHome = try values.decodeIfPresent(Bool.self, forKey: .personalizeHome) ?? true
        escrowUi = try values.decodeIfPresent(Bool.self, forKey: .escrowUi) ?? false
        sendReadReceipts = try values.decodeIfPresent(Bool.self, forKey: .sendReadReceipts) ?? true
    }
}
struct ImageProxySettings: Codable, Equatable {
    var enabled = true
    var url = "https://imgproxy.iris.to"
    init() {}
    private enum CodingKeys: String, CodingKey { case enabled, url }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try values.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        url = try values.decodeIfPresent(String.self, forKey: .url) ?? url
    }
}
struct AISettings: Codable, Equatable {
    var enabled = false
    var provider = "compatible"
    var baseUrl = "https://api.openai.com/v1"
    var model = ""
    var interests = ""
    var curateFeed = false
}
struct MarketConversation: Decodable, Identifiable, Hashable {
    var timerSeconds: Int64? = nil
    let id: String
    let name: String
    let messages: [MarketMessage]
}
struct MarketMessageContext: Codable, Hashable {
    let threadId: String
    var orderId: String? = nil
    var listing: String? = nil
    static func order(_ id: String) -> Self { .init(threadId: String(id.split(separator: ":").last ?? Substring(id)), orderId: id) }
    var key: String { orderId.map { "order:" + $0 } ?? "thread:" + threadId }
}
extension Array where Element == MarketMessage {
    /// Money that was collected on the order page says nothing about the words before it.
    var hasUnread: Bool { last { !$0.mine && ($0.unread == true || $0.cashu?.collected != true) }?.unread == true }
}

/// A locked photo or file in a private message.
struct MarketFile: Decodable, Hashable {
    let nhash: String, name: String, image: Bool
}
struct MarketMessage: Decodable, Identifiable, Hashable {
    let id: String
    /// What was written, without its files.
    let text: String
    var files: [MarketFile]? = nil
    let mine: Bool
    let createdAt: Int64
    let delivery: String?
    var unread: Bool? = nil
    /// Written by an order as it moves along, not typed by a person.
    var update: Bool? = nil
    /// The seller of a cancelled order sends its money back with this.
    var refund: Bool? = nil
    var reactions: [NativeMessageReaction]? = nil
    let orderId: String?
    var context: MarketMessageContext? = nil
    var threadKey: String { orderId.map { "order:" + $0 } ?? context?.key ?? "general" }
    let cashu: CashuPayment?
    /// Stands in the text where a payment code was.
    private static let code = "Cashu payment"
    /// What the person wrote. A payment beside it is shown by itself.
    var words: String {
        guard cashu != nil else { return text == Self.code ? "Payment" : text.replacingOccurrences(of: Self.code, with: "payment code") }
        return text.replacingOccurrences(of: Self.code, with: " ").split(separator: " ").joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }
    /// The newest message in a list of chats. What became of an order may have come about by itself.
    var preview: String {
        let line = line
        guard mine, !line.isEmpty else { return line }
        return update == true ? (line == "Took the money back." ? "You took the money back." : line) : "You: " + line
    }
    /// One line for a list of chats.
    var line: String {
        guard text.isEmpty, let files, !files.isEmpty else {
            if text == Self.code { return "Payment" + (cashu.map { " · " + $0.formattedAmount } ?? "") }
            return text.replacingOccurrences(of: Self.code, with: "payment code").split(whereSeparator: \.isNewline).filter { !$0.allSatisfy(\.isWhitespace) }.joined(separator: " · ")
        }
        let photos = files.allSatisfy(\.image)
        return files.count == 1 ? (photos ? "Photo" : "File") : "\(files.count) \(photos ? "photos" : "files")"
    }
}

enum MarketJSON {
    static func decoder() -> JSONDecoder { let d = JSONDecoder(); d.keyDecodingStrategy = .convertFromSnakeCase; return d }
    static func encoder() -> JSONEncoder { let e = JSONEncoder(); e.keyEncodingStrategy = .convertToSnakeCase; return e }
    static func object<T: Encodable>(_ value: T) throws -> Any { try JSONSerialization.jsonObject(with: encoder().encode(value)) }
}

// Extract actionable core copy without changing generated UniFFI error conformance.
func marketErrorMessage(_ error: Error) -> String {
    if let coreError = error as? MarketError {
        switch coreError { case .Operation(let reason): return reason }
    }
    return error.localizedDescription
}

struct MarketConnection: Decodable, Hashable {
    let badge: String?
    let followDistance: Int?
    let followedByFriends: Int
    let description: String
}
struct MarketPerson: Decodable, Hashable, Identifiable {
    let author: String
    let name: String
    let pictureUrl: String?
    let connection: MarketConnection
    var id: String { author }
}
struct PublicMarketProfile: Decodable {
    let person: MarketPerson
    let about: String
    let website: String?
    let following: [MarketPerson]
    let followingCount: Int
    let followingLoaded: Bool
    let followers: [MarketPerson]
    let followersLoaded: Bool?
    let followersLoading: Bool?
    let followersError: String?
    let followedByKnown: [MarketPerson]
    let graphRoot: String
    let graphLabel: String
    let graphContextLoaded: Bool
    let coverage: String
    let loading: Bool
    let error: String?
}

struct MarketCollection: Decodable, Identifiable {
    let identifier: String
    let eventId: String
    let title: String
    let delivery: String
    let members: [Member]
    var id: String { identifier }

    struct Member: Decodable, Identifiable {
        let id: String
        let listing: MarketListing?
    }
}

struct ProfileListingPage: Decodable {
    let collections: [MarketCollection]?
    let collectionsError: String?
    let author: String
    let listings: [MarketListing]
    let loading: Bool
    let canLoadMore: Bool
    let error: String?
}

struct LocalCurationBatch: Decodable {
    let id: String
    let interests: String
    let homeFeed: Bool?
    let candidates: [Candidate]
    struct Candidate: Decodable { let listing: MarketListing; let eventId: String }
}
