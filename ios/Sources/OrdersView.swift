import SwiftUI
import UniformTypeIdentifiers

struct OrderSelection: Identifiable { let id: String; var finish = false }

private struct OrderHistoryExport: Transferable {
    let orders: [MarketOrder]
    let owner: String
    let people: [String: MarketPerson]

    static var transferRepresentation: some TransferRepresentation {
        DataRepresentation(exportedContentType: .commaSeparatedText) { (export: Self) in
            let csv = MarketOrderHistory.csv(export.orders, owner: export.owner) { export.people[$0]?.displayName ?? "" }
            return Data(csv.utf8)
        }.suggestedFileName("iris-market-orders.csv")
    }
}

struct OrdersView: View {
    @EnvironmentObject private var store: MarketStore
    @State private var section = MarketOrderList.purchases
    @State private var offerService = false
    @State private var published: MarketListing?
    @State private var newService: MarketListing?
    @State private var askForBackup = false
    @State private var earning: OrderSelection?
    /// Shows the list that the open order is in.
    private func followOpened() -> Bool {
        let owner = store.snapshot.publicKey
        guard let order = store.snapshot.orders.first(where: { $0.id == store.activeOrderID }) else { return false }
        if !section.contains(order, owner: owner), let list = [MarketOrderList.purchases, .sales, .deliveries].first(where: { $0.contains(order, owner: owner) }) { section = list }
        return true
    }
    /// Somebody with something for sale has a profile to lose, even before the first order.
    private var sells: Bool { store.snapshot.listings.contains { $0.author == store.snapshot.publicKey } }
    private var jobsAvailable: Bool {
        // Someone who only buys or sells never sees this list. Settings offers the service.
        !store.demo && (store.snapshot.settings.escrowUi && store.snapshot.escrowDefault == nil || !store.snapshot.escrowJobs.isEmpty)
    }
    @State private var period = MarketOrderPeriod.all
    @State private var basketSeller: String?
    @State private var requestedOrder: String?
    private var historySection: Bool { [.purchases, .sales, .archived].contains(section) }
    private var selection: Binding<OrderSelection?> {
        Binding(get: { store.activeOrderID.map { OrderSelection(id: $0) } }, set: { store.activeOrderID = $0?.id })
    }
    private func waits(_ list: MarketOrderList, _ owner: String) -> Bool {
        if list == .escrow { return store.snapshot.escrowJobs.contains(where: \.needsProvider) }
        return list != .archived && store.snapshot.orders.contains { $0.waitsForMe && list.contains($0, owner: owner) }
    }
    var body: some View {
        let owner = store.snapshot.publicKey
        let listed = store.snapshot.orders.filter { section.contains($0, owner: owner) }
        // What waits for this person comes first.
        let sectionOrders = listed.filter(\.waitsForMe) + listed.filter { !$0.waitsForMe }
        let orders = historySection ? sectionOrders.filter { period.includes($0.createdAt) } : sectionOrders
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Orders").marketFont(size: 30, weight: .medium).tracking(-1)
                ScrollViewReader { tabs in ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(MarketOrderList.allCases.filter { $0 != .escrow || jobsAvailable }, id: \.self) { value in
                            Button { section = value } label: {
                                HStack(spacing: 6) {
                                    Text(value.rawValue).marketFont(size: 13, weight: .medium)
                                    if section != value, waits(value, owner) {
                                        Circle().fill(MarketTheme.action).frame(width: 7, height: 7).accessibilityLabel("Waiting for you")
                                    }
                                }.padding(.horizontal, 14).padding(.vertical, 11)
                                    .foregroundStyle(section == value ? MarketTheme.onAction : MarketTheme.ink)
                                    .background(section == value ? MarketTheme.action : MarketTheme.surface, in: Capsule())
                            }.buttonStyle(.plain).id(value).accessibilityIdentifier("orders\(value.rawValue)")
                        }
                    }
                }.onChange(of: section) { value in withAnimation { tabs.scrollTo(value) } } }
                if section == .escrow && jobsAvailable {
                    EscrowJobsList()
                    if store.snapshot.settings.escrowUi && !store.snapshot.offersEscrow {
                        Button("Offer escrow services") { offerService = true }
                            .marketFont(size: 14, weight: .semibold).buttonStyle(.bordered).disabled(!store.snapshot.canSign)
                        if !store.snapshot.canSign { Text("Use the device holding your profile key to offer escrow services.").font(.caption).foregroundStyle(MarketTheme.muted) }
                    }
                }
                if section == .deliveries && !store.demo {
                    HStack(spacing: 10) {
                        Button { earning = OrderSelection(id: "work") } label: { Label("Find work", systemImage: "magnifyingglass") }.accessibilityIdentifier("findTransportWork")
                        Button { earning = OrderSelection(id: "service") } label: { Label(store.snapshot.offersTransport ? "My service" : "Offer deliveries", systemImage: "bicycle") }.accessibilityIdentifier("offerDeliveries")
                    }.marketFont(size: 14, weight: .semibold).buttonStyle(.bordered)
                }
                if [.purchases, .sales, .deliveries].contains(section) { DeviceHistoryCard() }
                // What somebody is about to order comes before reminders.
                if section == .purchases, let basket = store.snapshot.basket, !basket.isEmpty || !store.snapshot.goneFromBasket.isEmpty {
                    BasketSection(groups: basket, gone: store.snapshot.goneFromBasket) { basketSeller = $0.seller }
                }
                let ownList = [.purchases, .sales, .deliveries].contains(section), quiet = store.snapshot.deviceHistory?.asking.isEmpty != false
                if ownList, store.snapshot.serverCopy?.offer == true { ServerCopyOfferCard() }
                else if ownList && quiet && (!store.snapshot.orders.isEmpty || sells) {
                    if store.offersNotifications && !store.snapshot.orders.isEmpty { NotificationOfferCard() }
                    else if askForBackup { ProfileBackupReminderCard { askForBackup = store.asksForBackup } }
                }
                // A few orders need no history tools.
                if historySection && sectionOrders.count > 5 {
                    HStack {
                        Picker("Period", selection: $period) { ForEach(MarketOrderPeriod.allCases) { Text($0.rawValue).tag($0) } }.pickerStyle(.menu).accessibilityIdentifier("ordersPeriod")
                        Spacer()
                        let export = OrderHistoryExport(orders: orders, owner: owner, people: store.snapshot.people)
                        ShareLink(item: export, preview: SharePreview("\(section.rawValue) — Iris Market")) {
                            Label("Export CSV", systemImage: "square.and.arrow.up")
                        }.marketFont(size: 14, weight: .medium).disabled(orders.isEmpty)
                    }
                    Text(MarketOrderHistory.summary(orders)).font(.caption).foregroundStyle(MarketTheme.muted)
                }
                if section == .escrow && jobsAvailable {
                    EmptyView() // Escrow jobs are listed above.
                } else if orders.isEmpty && !sectionOrders.isEmpty {
                    MarketEmptyState(symbol: "calendar", title: "No orders in this period", description: "Choose another period to see earlier orders.")
                } else if orders.isEmpty {
                    MarketEmptyState(symbol: "shippingbox.fill", title: section == .archived ? "Nothing archived" : "No \(section.rawValue.lowercased()) yet", description: store.snapshot.deviceHistory?.waiting == true && [.purchases, .sales].contains(section) ? "New orders appear here. " + DeviceHistory.elsewhere : section == .purchases ? "Your orders appear here." : section == .sales ? "Order requests for your listings appear here." : section == .deliveries ? "Deliver parcels or drive people, with your own prices and hours. Jobs you take appear here." : "Finished orders can be kept here.")
                } else {
                    LazyVStack(spacing: 12) {
                        ForEach(orders) { order in
                            Button { store.activeOrderID = order.id } label: { OrderRow(order: order, person: store.snapshot.people[order.other(store.snapshot.publicKey)]?.displayName ?? "", mine: order.seller == owner) }.buttonStyle(.plain)
                        }
                    }
                }
            }.padding(23)
        }.foregroundStyle(MarketTheme.ink)
            .onChange(of: jobsAvailable) { available in if !available && section == .escrow { section = .purchases } }
            .onChange(of: store.snapshot.publicKey) { _ in askForBackup = store.asksForBackup }
            .onChange(of: store.ready) { _ in askForBackup = store.asksForBackup }
            .onAppear {
                askForBackup = store.asksForBackup
                // Open on what waits for this person, or else on the latest activity.
                let owner = store.snapshot.publicKey
                // A waiting basket keeps Purchases open.
                guard (store.snapshot.basket ?? []).isEmpty else { return }
                if section == .purchases, waits(.escrow, owner), !store.snapshot.orders.contains(where: \.waitsForMe) { section = .escrow; return }
                // Closing an order that was just sent leaves its own list behind it.
                if followOpened() { return }
                guard section == .purchases, let latest = store.snapshot.orders.filter({ !$0.archived }).max(by: { ($0.waitsForMe ? 1 : 0, $0.updatedAt) < ($1.waitsForMe ? 1 : 0, $1.updatedAt) }) else { return }
                if let list = [MarketOrderList.purchases, .sales, .deliveries].first(where: { $0.contains(latest, owner: owner) }) { section = list }
            }
            .onChange(of: store.activeOrderID) { _ in _ = followOpened() }
            .marketPage(isPresented: $offerService, onDismiss: { newService = published; published = nil }) { NewListingView(providerService: true, published: $published).marketListingEditorSheetScope() }
            .marketPage(item: $newService) { ListingDetailView(listing: $0).marketSheetScope() }
            .marketPage(item: $earning) { value in CourierWorkspaceView(section: value.id).marketSheetScope() }
            .marketPage(item: selection) { value in OrderDetailView(orderID: value.id).marketSheetScope() }
            .marketPage(isPresented: Binding(get: { basketSeller != nil }, set: { if !$0 { basketSeller = nil } }), onDismiss: {
                // Open the new order once the review sheet has closed.
                if let id = requestedOrder, !id.isEmpty { store.activeOrderID = id }
                requestedOrder = nil
            }) {
                if let seller = basketSeller { BasketCheckoutView(seller: seller, requested: $requestedOrder).marketSheetScope() }
            }
    }
}

/// The basket on Purchases: one card per seller, each requested as one order.
private struct BasketSection: View {
    @EnvironmentObject private var store: MarketStore
    let groups: [MarketBasketGroup]
    let gone: [MarketGoneListing]
    let onCheckout: (MarketBasketGroup) -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Basket").marketFont(size: 20, weight: .semibold)
            ForEach(gone) { listing in
                HStack {
                    Text("\(listing.title) is no longer available.").marketFont(size: 15).foregroundStyle(MarketTheme.muted).frame(maxWidth: .infinity, alignment: .leading)
                    Button("Remove") { store.setBasketQuantity(listing.id, 0) }.marketFont(size: 15, weight: .medium)
                }.accessibilityIdentifier("basketGone")
            }
            ForEach(groups) { group in
                VStack(alignment: .leading, spacing: 14) {
                    UserRow(person: store.snapshot.people[group.seller] ?? .unnamed(group.seller), subtitle: "Seller")
                    ForEach(group.items) { line in
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(alignment: .firstTextBaseline) {
                                Text(line.listing.title).marketFont(size: 16, weight: .medium).lineLimit(2)
                                Spacer(minLength: 8)
                                Text(line.formattedTotal).marketFont(size: 15)
                            }
                            HStack(spacing: 12) {
                                Button { store.setBasketQuantity(line.listing.id, line.quantity - 1) } label: { Image(systemName: line.quantity == 1 ? "trash.fill" : "minus").frame(width: 22, height: 22) }
                                    .buttonStyle(.bordered).accessibilityLabel(line.quantity == 1 ? "Remove \(line.listing.title)" : "One fewer \(line.listing.title)")
                                Text("\(line.quantity)").marketFont(size: 16, weight: .medium).monospacedDigit().frame(minWidth: 24).accessibilityLabel("Quantity \(line.quantity)")
                                Button { store.setBasketQuantity(line.listing.id, line.quantity + 1) } label: { Image(systemName: "plus").frame(width: 22, height: 22) }
                                    .buttonStyle(.bordered).accessibilityLabel("One more \(line.listing.title)")
                            }
                        }
                    }
                    if let delivery = group.deliveryCharge { Text(delivery.sentence + ", if the seller brings it").marketFont(size: 13).foregroundStyle(MarketTheme.muted) }
                    if group.items.count > 1, let total = group.total {
                        Divider()
                        HStack { Text("Total").fontWeight(.semibold); Spacer(); Text(total.formatted).fontWeight(.semibold) }.marketFont(size: 16)
                    }
                    Button("Review order") { onCheckout(group) }
                        .buttonStyle(PrimaryButton()).disabled(store.demo || store.busy || !store.snapshot.canSign).accessibilityIdentifier("basketRequestOrder")
                }.padding(18).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
            }
        }
    }
}

/// Reviews one seller's basket before it becomes an order request.
struct BasketCheckoutView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    let seller: String
    @Binding var requested: String?
    @State private var note = ""
    @State private var fulfillment: MarketFulfillment? = .merchantDelivery
    @State private var deliverTo = MarketDeliveryPlace(label: "Delivery address")
    @State private var addressMissing = false
    /// Counts the tries without an address, so each of them shows the person what is missing.
    @State private var tries = 0
    @StateObject private var payment = OrderPaymentChoice()
    @State private var escrowReview: BasketEscrowReview?
    @State private var createdOrderID: String?
    /// What each seller asked for when this page opened.
    @State private var asked: [String: [String?]] = [:]
    private struct BasketEscrowReview: Identifiable { let id: String; let checkout: EscrowCheckout }
    private func checkout(_ line: MarketBasketLine, goods: Bool) -> EscrowCheckout {
        EscrowCheckout(quantity: line.quantity, note: note.trimmingCharacters(in: .whitespacesAndNewlines),
            fulfillment: goods ? fulfillment : nil, deliverTo: address(goods), consumeBasket: true, choosesProvider: payment.otherProvider)
    }
    private func address(_ goods: Bool) -> MarketDeliveryPlace? { goods && fulfillment == .merchantDelivery ? deliverTo.named("Delivery") : nil }
    private var group: MarketBasketGroup? { store.snapshot.basket?.first { $0.seller == seller } }
    var body: some View {
        MarketNavigationContainer {
            ScrollViewReader { page in ScrollView {
                VStack(alignment: .leading, spacing: 23) {
                    if let group {
                        let goods = group.items.allSatisfy { $0.listing.hasGoodsFulfillment }
                        Text(group.items.count == 1 ? group.items[0].listing.title : "\(group.count) items").marketFont(size: 30, weight: .medium)
                        if let total = group.total { Text(total.formatted).marketFont(size: 26, weight: .semibold) }
                        UserRow(person: store.snapshot.people[seller] ?? .unnamed(seller), subtitle: "Seller")
                        let delivery = goods && fulfillment == .merchantDelivery ? group.deliveryCharge : nil
                        if goods { FulfillmentPicker(selection: $fulfillment, deliverTo: $deliverTo, missing: addressMissing, cost: group.deliveryCharge, listing: group.items.first?.listing) }
                        if let delivery, !delivery.free, let total = group.deliveredTotal { TotalWithDelivery(total: total.formatted) }
                        TextField("Note · optional", text: $note, axis: .vertical).lineLimit(3...6).padding(16).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 16))
                            .onChange(of: note) { value in if value.count > 2000 { note = String(value.prefix(2000)) } }
                        VStack(spacing: 10) {
                            ForEach(group.items) { line in
                                VStack(alignment: .leading, spacing: 8) {
                                    HStack(alignment: .firstTextBaseline) { Text("\(line.quantity) × \(line.listing.title)"); Spacer(minLength: 8); Text(line.formattedTotal) }.marketFont(size: 15)
                                    if !store.demo && group.items.count > 1 && line.offersEscrowCheckout {
                                        Button {
                                            let checkout = checkout(line, goods: goods)
                                            store.startEscrowCheckout { escrowReview = BasketEscrowReview(id: line.id, checkout: checkout) }
                                        } label: {
                                            Label("Order this item with protected payment", systemImage: "lock.shield.fill")
                                        }.disabled(store.busy || !store.snapshot.canSign).accessibilityIdentifier("basketEscrow.\(line.id)")
                                    }
                                }
                            }
                            if !store.demo && group.items.count > 1 && group.items.contains(where: { $0.offersEscrowCheckout }) {
                                Text("Payment protection covers one listing at a time. Your other items stay in the basket.").font(.caption).foregroundStyle(MarketTheme.muted)
                            }
                        }
                        let single = !store.demo && group.items.count == 1 && group.items[0].offersEscrowCheckout ? group.items.first : nil
                        if let line = single { OrderPaymentChoiceView(choice: payment, listing: line.listing, quantity: line.quantity, delivery: delivery) }
                        if single == nil || !payment.undecided { OrderPaymentTiming(protected: single != nil && payment.protected, direct: single == nil && !store.demo, several: group.items.count > 1) }
                        ForEach(group.items) { line in if let before = asked[line.listing.id] { PriceChanged(listing: line.listing, asked: before, named: group.items.count > 1) } }
                        MarketInlineError()
                        Button(single != nil && payment.choosesProvider ? payment.nextTitle : "Send order request") {
                            addressMissing = goods && fulfillment == .merchantDelivery && address(goods) == nil
                            if addressMissing { tries += 1 }
                            guard !addressMissing, single == nil || payment.ready() else { return }
                            if let line = single, payment.protected {
                                let review = checkout(line, goods: goods)
                                store.whenNamed { store.startEscrowCheckout { if payment.choosesProvider { escrowReview = BasketEscrowReview(id: line.id, checkout: review) } else { payment.send(line.id, review) } } }
                                return
                            }
                            store.requestBasketOrder(seller: seller, note: note.trimmingCharacters(in: .whitespacesAndNewlines), fulfillment: goods ? fulfillment : nil, deliverTo: address(goods)) { id in
                                guard let id else { return }
                                requested = id; dismiss()
                            }
                        }.buttonStyle(PrimaryButton()).disabled(store.demo || store.busy || payment.sending != nil || !store.snapshot.canSign).accessibilityIdentifier("requestBasketOrder")
                    } else if payment.sending == nil {
                        MarketEmptyState(symbol: "basket.fill", title: "Basket is empty", description: "Add listings from this seller to order them together.")
                    }
                    // Ordering empties the basket, so this stays outside of it until the request is sent.
                    OrderPaymentSender(choice: payment) { requested = $0; dismiss() }
                }.padding(24)
            }.onChange(of: tries) { _ in withAnimation { page.scrollTo("receiving", anchor: .top) } } }.background(MarketTheme.paper).marketKeyboardDismissal().foregroundStyle(MarketTheme.ink).navigationTitle("Review order").marketInlineTitle()
                .interactiveDismissDisabled(!note.isEmpty || ![store.snapshot.used?.delivery?.address, ""].contains(deliverTo.address))
                .onAppear { if asked.isEmpty { asked = Dictionary((group?.items ?? []).map { ($0.listing.id, $0.listing.asks) }) { first, _ in first } } }
                .escrowProviderPage(payment)
                .marketPage(item: $escrowReview, onDismiss: {
                    if let createdOrderID { requested = createdOrderID; dismiss() }
                }) { review in
                    MarketplaceEscrowView(listingID: review.id, checkout: review.checkout, created: $createdOrderID).marketSheetScope()
                }
                .toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { dismiss() } } }
        }
    }
}

/// Nobody orders at a price they have not seen, so a change says so above the button.
private struct PriceChanged: View {
    let listing: MarketListing
    let asked: [String?]
    var named = false
    var body: some View {
        if asked != listing.asks {
            Text(listing.asks.prefix(2) != asked.prefix(2) ? "The seller just changed the price\(named ? " of \(listing.title)" : ""). It’s now \(listing.formattedPrice)." : "The seller just changed the delivery cost. Check it before you send.")
                .marketFont(size: 16, weight: .semibold).accessibilityIdentifier("priceChanged")
        }
    }
}

struct OrderRow: View {
    let order: MarketOrder
    /// Who the order is with, so two orders for the same thing can be told apart.
    let person: String
    let mine: Bool
    private var title: String { order.title.isEmpty ? "Order" : order.title }
    /// Every job has the same service, so the customer comes first.
    private var customer: Bool { mine && order.deliveryRequest != nil && !person.isEmpty }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 15) {
                if let image = order.displayImage, let url = URL(string: image) {
                    CachedAsyncImage(url: url, targetSize: CGSize(width: 56, height: 56)) { picture in
                        picture.resizable().scaledToFill()
                    } placeholder: {
                        MarketTheme.paper
                    }.frame(width: 56, height: 56).clipShape(RoundedRectangle(cornerRadius: 12)).accessibilityHidden(true)
                }
                Text(customer ? person : title).marketFont(size: 17, weight: .semibold).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                if !order.items.isEmpty { Text(order.headline(NativeWalletUnits.isTest)).marketFont(size: 16, weight: .medium) }
            }
            HStack {
                Text([customer ? title : person, Date(timeIntervalSince1970: Double(order.createdAt)).formatted(.dateTime.day().month().hour().minute())].filter { !$0.isEmpty }.joined(separator: " · ")).foregroundStyle(MarketTheme.muted).lineLimit(1)
                Spacer()
                if order.escrowTradeId != nil { Image(systemName: "lock.shield.fill").foregroundStyle(MarketTheme.muted).accessibilityLabel("Protected payment") }
                Text(order.statusLabel)
            }.marketFont(size: 12)
            if let trip = order.trip {
                Text(trip).marketFont(size: 13).foregroundStyle(MarketTheme.ink).multilineTextAlignment(.leading).lineLimit(2)
            }
            if let step = order.openStep {
                Label(step.title, systemImage: step.yours ? "arrow.right.circle.fill" : "clock.fill").marketFont(size: 13, weight: step.yours ? .semibold : .regular)
                    .foregroundStyle(step.yours ? MarketTheme.ink : MarketTheme.muted).multilineTextAlignment(.leading)
            }
            if order.sync == "queued" { Text("Waiting to send").marketFont(size: 11).foregroundStyle(MarketTheme.muted) }
        }.padding(18).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
    }
}

private struct CargoChoice: View {
    @Binding var cargo: String?
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Who or what is going?").font(.headline)
            ForEach(["People", "A parcel"], id: \.self) { kind in
                Button { cargo = kind } label: {
                    Label(kind, systemImage: cargo == kind ? "largecircle.fill.circle" : "circle").frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityAddTraits(cargo == kind ? .isSelected : [])
            }
        }
    }
}

private struct FulfillmentPicker: View {
    @Binding var selection: MarketFulfillment?
    @EnvironmentObject private var store: MarketStore
    @Binding var deliverTo: MarketDeliveryPlace
    /// The buyer tried to order without the address the seller needs.
    let missing: Bool
    let cost: MarketDeliveryCost?
    /// Without an earlier delivery, an address is probably near what they buy.
    let listing: MarketListing?
    private var near: PlaceNear {
        let used = store.snapshot.used?.delivery?.coordinates
        return listing.map { PlaceNear(MarketDeliveryPlace(label: "", address: "", coordinates: used), or: $0) } ?? PlaceNear(used)
    }
    private func title(_ option: MarketFulfillment) -> String {
        guard option == .merchantDelivery, let cost else { return option.checkoutLabel }
        return option.checkoutLabel + " · " + (cost.free ? "free" : cost.label)
    }
    var body: some View {
        #if !os(macOS)
        // A menu hides its own title on phones.
        Text("Delivery or pickup").font(.headline).accessibilityHidden(true)
        #endif
        Picker("Delivery or pickup", selection: $selection) {
            ForEach(MarketFulfillment.allCases, id: \.self) { option in Text(title(option)).tag(Optional(option)) }
            Text("Agree in chat").tag(nil as MarketFulfillment?)
        }.accessibilityIdentifier("orderFulfillment").id("receiving")
            // The system cuts off a second line in this button.
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        if selection == .merchantDelivery {
            PrivateDeliveryPlaceField(place: $deliverTo, near: near).onAppear {
                guard deliverTo.address.isEmpty, let place = store.snapshot.used?.delivery else { return }
                deliverTo.address = place.address; deliverTo.coordinates = place.coordinates
            }
        }
        if selection == .merchantDelivery && missing && deliverTo.named("Delivery") == nil {
            Text("Add your delivery address, or choose another way to get your order.").marketFont(size: 13).foregroundStyle(.red).accessibilityIdentifier("deliveryAddressMissing")
        }
        if let note = selection?.checkoutNote { Text(selection == .merchantDelivery && cost == nil ? note + " Agree on the delivery cost with them in messages." : note).font(.caption).foregroundStyle(MarketTheme.muted) }
    }
}

private struct TotalWithDelivery: View {
    let total: String
    var body: some View {
        HStack(alignment: .firstTextBaseline) { Text("Total with delivery").font(.headline); Spacer(); Text(total).marketFont(size: 22, weight: .semibold) }
            .accessibilityElement(children: .combine).accessibilityIdentifier("totalWithDelivery")
    }
}

struct OrderReviewView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    let listing: MarketListing
    @Binding var requested: Bool
    @State private var quantity = 1
    @State private var note = ""
    @State private var cargo: String?
    @State private var people = 1
    @State private var pickup = MarketDeliveryPlace(label: "Pickup")
    @State private var destination = MarketDeliveryPlace(label: "Destination")
    @State private var requestError: String?
    @State private var deliverTo = MarketDeliveryPlace(label: "Delivery address")
    @State private var addressMissing = false
    /// Counts the tries without an address, so each of them shows the person what is missing.
    @State private var tries = 0
    @StateObject private var payment = OrderPaymentChoice()
    @State private var checkout: EscrowCheckout?
    @State private var createdOrderID: String?
    @State private var fulfillment: MarketFulfillment? = .merchantDelivery
    @State private var asked: [String?]?
    /// Part of the price when the seller brings the order.
    private var delivery: MarketDeliveryCost? { fulfillment == .merchantDelivery ? listing.deliveryCharge : nil }
    private var canUseEscrow: Bool { !store.demo && listing.offersOrderEscrow }
    private var protected: Bool { canUseEscrow && payment.protected }
    /// Somebody who takes both has to know what to come with.
    private var either: Bool { listing.transportType == .both }
    private var riding: Bool { either ? cargo == "People" : listing.transportType == .passenger }
    /// More than what the page filled in from earlier orders.
    private var typed: Bool {
        let used = store.snapshot.used, before = store.tripBefore(listing)
        return note != (listing.isTransportService ? before.note ?? "" : "") || ![before.trip?.pickup.address, ""].contains(pickup.address)
            || ![before.trip?.destination.address, ""].contains(destination.address) || ![used?.delivery?.address, ""].contains(deliverTo.address)
    }
    private var submitLabel: String {
        if protected && payment.choosesProvider { return payment.nextTitle }
        return listing.transportType?.requestLabel ?? "Send order request"
    }
    var body: some View {
        MarketNavigationContainer {
            ScrollViewReader { page in ScrollView {
                VStack(alignment: .leading, spacing: 23) {
                    Text(listing.title).marketFont(size: 30, weight: .medium)
                    if quantity > 1 {
                        let item = MarketOrderItem(id: listing.id, title: listing.title, price: listing.price, currency: listing.currency, quantity: quantity)
                        Text("Total · \(item.lineFormattedPrice)").marketFont(size: 26, weight: .semibold)
                        Text("\(listing.formattedPrice) each").font(.subheadline).foregroundStyle(MarketTheme.muted)
                    } else { Text(listing.formattedPrice).marketFont(size: 26, weight: .semibold) }
                    UserRow(person: store.snapshot.people[listing.author] ?? .unnamed(listing.author))
                    if !listing.isTransportService { Stepper("Quantity: \(quantity)", value: $quantity, in: 1...999).accessibilityIdentifier("orderQuantity") }
                    if either { CargoChoice(cargo: $cargo) }
                    if riding {
                        Stepper(value: $people, in: 1...MarketDeliveryRequest.mostPeople) { HStack { Text("How many people are going?"); Spacer(); Text("\(people)").monospacedDigit() } }
                            .accessibilityValue(MarketDeliveryRequest.people(people)).accessibilityIdentifier("ridePeople")
                    }
                    TextField(listing.isTransportService ? "When, and anything they should know · optional" : "Note · optional", text: $note, axis: .vertical).lineLimit(3...6).padding(16).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 16)).accessibilityIdentifier("orderNote")
                        .onChange(of: note) { value in if value.count > 2000 { note = String(value.prefix(2000)) } }
                    if listing.isTransportService {
                        PrivateDeliveryPlaceField(place: $pickup, near: PlaceNear(destination, or: listing)).id("receiving").onAppear {
                            // Somebody else is looked for after a driver or courier dropped out, so the trip is known.
                            guard pickup.address.isEmpty, destination.address.isEmpty, let trip = store.tripBefore(listing).trip else { return }
                            pickup.address = trip.pickup.address; pickup.coordinates = trip.pickup.coordinates
                            destination.address = trip.destination.address; destination.coordinates = trip.destination.coordinates
                            people = min(trip.passengers ?? 1, MarketDeliveryRequest.mostPeople); if either { cargo = trip.passengers == nil ? "A parcel" : "People" }
                            if note.isEmpty { note = store.tripBefore(listing).note ?? "" }
                        }
                        PrivateDeliveryPlaceField(place: $destination, near: PlaceNear(pickup, or: listing))
                    }
                    if listing.hasGoodsFulfillment { FulfillmentPicker(selection: $fulfillment, deliverTo: $deliverTo, missing: addressMissing, cost: listing.deliveryCharge, listing: listing) }
                    if let delivery, !delivery.free { TotalWithDelivery(total: delivery.total(MarketOrderItem(id: listing.id, title: listing.title, price: listing.price, currency: listing.currency, quantity: quantity), each: listing.displayPrice.map { MarketOrderDisplayPrice(amount: $0.amount, currency: $0.currency, stale: $0.stale) })) }
                    if let requestError { Text(requestError).foregroundStyle(.red).font(.caption) }
                    if canUseEscrow { OrderPaymentChoiceView(choice: payment, listing: listing, quantity: quantity, delivery: delivery) }
                    if !canUseEscrow || !payment.undecided { OrderPaymentTiming(protected: protected, trip: listing.isTransportService, direct: !canUseEscrow && !store.demo) }
                    if let asked { PriceChanged(listing: listing, asked: asked) }
                    MarketInlineError()
                    Button {
                        do {
                            if either && cargo == nil { requestError = "Choose whether people or a parcel are going."; return }
                            let delivery = listing.isTransportService ? MarketDeliveryRequest(pickup: pickup, destination: destination, passengers: riding ? people : nil) : nil
                            let choice = listing.hasGoodsFulfillment ? fulfillment : nil
                            let address = choice == .merchantDelivery ? deliverTo.named("Delivery") : nil
                            if let delivery { _ = try delivery.projection() }
                            addressMissing = choice == .merchantDelivery && address == nil
                            if addressMissing { tries += 1 }
                            guard !addressMissing, !canUseEscrow || payment.ready() else { return }
                            requestError = nil
                            let orderNote = [cargo == "A parcel" ? cargo : nil, note.trimmingCharacters(in: .whitespacesAndNewlines)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ". ")
                            if protected {
                                let review = EscrowCheckout(quantity: quantity, note: orderNote, delivery: delivery, fulfillment: choice, deliverTo: address, choosesProvider: payment.otherProvider)
                                store.whenNamed { store.startEscrowCheckout { if payment.choosesProvider { checkout = review } else { payment.send(listing.id, review) } } }
                            } else {
                                store.requestOrder(listing, quantity: quantity, note: orderNote, fulfillment: choice, deliverTo: address, deliveryRequest: delivery) { success in if success { dismiss(); requested = true } }
                            }
                        } catch { requestError = error.localizedDescription; tries += 1 }
                    } label: { Text(submitLabel) }
                        .buttonStyle(PrimaryButton()).disabled(store.demo || store.busy || payment.sending != nil || !store.snapshot.canSign).accessibilityIdentifier("requestOrder")
                    OrderPaymentSender(choice: payment) { store.activeOrderID = $0; dismiss(); requested = true }
                }.padding(24)
            }.onChange(of: tries) { _ in withAnimation { page.scrollTo("receiving", anchor: .top) } } }.background(MarketTheme.paper).marketKeyboardDismissal().foregroundStyle(MarketTheme.ink).navigationTitle("Review order").marketInlineTitle()
                .onAppear { if asked == nil { asked = listing.asks } }
                // Whoever has typed something leaves with Cancel, not with a slip of the thumb.
                .interactiveDismissDisabled(typed)
                .escrowProviderPage(payment)
                .marketPage(item: $checkout, onDismiss: {
                    if let createdOrderID { store.activeOrderID = createdOrderID; dismiss(); requested = true }
                }) { review in
                    MarketplaceEscrowView(listingID: listing.id, checkout: review, created: $createdOrderID).marketSheetScope()
                }
                .toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { dismiss() } } }
        }
    }
}
