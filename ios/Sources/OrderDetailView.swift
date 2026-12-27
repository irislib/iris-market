import SwiftUI

struct OrderDetailView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    private let opened: String
    /// The order that took this one's place, when it was sent again with another provider.
    @State private var sentAgain: String?
    private var orderID: String { sentAgain ?? opened }
    init(orderID: String) { opened = orderID }
    @StateObject private var wallet = NativeWalletModel()
    @State private var editingRoute = false
    @State private var addingPickup = false
    @State private var cancelling = false
    @State private var takingDown = false
    @State private var finishing = false
    @State private var archiving = false
    @State private var arrangingDelivery = false
    /// The order somebody pays for: this one, or its courier's job.
    @State private var paying: OrderSelection?
    @State private var requestingPayment = false
    @State private var asking = false
    @State private var confirmingPayment = false
    /// Money that waits is collected, not confirmed by hand, unless collecting it has failed.
    @State private var uncollected = false
    /// The payment that came back just now.
    @State private var tookBack: String?
    /// The order that a chat is open about: this one, or its courier's job.
    @State private var chatAbout: OrderSelection?
    @State private var relatedOrder: OrderSelection?
    @State private var profile: OrderSelection?
    @State private var arrivalClockStart = Date()
    private var order: MarketOrder? { store.snapshot.orders.first { $0.id == orderID } }
    private var owner: String { store.snapshot.publicKey }
    private var busy: Bool { store.busy || store.demo || wallet.busy || asking }
    private var sheetOpen: Bool { editingRoute || addingPickup || arrangingDelivery || paying != nil || requestingPayment || confirmingPayment || chatAbout != nil || profile != nil || relatedOrder != nil }
    var body: some View {
        let order = self.order
        let currentMoney = order.flatMap(money)
        let waiting = currentMoney != nil
        let paidQuestion = order?.cancelQuestion
        MarketNavigationContainer {
            ScrollView {
                if let order { detail(order) }
                else { MarketEmptyState(symbol: "shippingbox.fill", title: "Order unavailable", description: "This order is not available for this profile.") }
            }.background(MarketTheme.paper).foregroundStyle(MarketTheme.ink).navigationTitle("Order").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .confirmationAction) { MarketDoneButton { dismiss() } } }
                .modifier(pages(for: order))
                .alert(waiting ? "Is this money already in your wallet?" : "Do you have the money?", isPresented: $confirmingPayment) { Button("Yes, I have it") { if let order { received(order, currentMoney) } }; Button("Not yet", role: .cancel) {} } message: {
                    Text(waiting ? "It could not be collected here. Check your wallet first: until you collect it, \(order?.deliveryRequest == nil ? "the buyer" : "the customer") can take it back." : "Confirm only when it is in your hand or in your wallet. The order then counts as paid, and that can’t be undone.")
                }
                .alert(order?.archiveQuestion?.title ?? "Archive order?", isPresented: $archiving) {
                    Button("Archive anyway") { if let order { store.archiveOrder(order) { if $0 { dismiss() } } } }
                    Button("Keep order", role: .cancel) {}
                } message: { Text(order?.archiveQuestion?.detail ?? "") }
                .alert(order?.finishQuestion?.title ?? "", isPresented: $finishing) {
                    Button("Yes, it’s done") { if let order { finish(order) } }
                    Button("Not yet", role: .cancel) {}
                } message: { Text(order?.finishQuestion?.detail ?? "") }
                .alert("Take the listing down?", isPresented: $takingDown) {
                    Button("Take it down", role: .destructive) { takeDown(order) }
                    Button("Cancel", role: .cancel) {}
                } message: { Text("People can no longer order it. Orders you already have stay open.") }
                .alert(paidQuestion?.title ?? (order?.status == "requested" && order?.seller == owner ? "Decline this request?" : "Cancel this order?"), isPresented: $cancelling) {
                    Button(paidQuestion != nil ? "Cancel anyway" : order?.status == "requested" && order?.seller == owner ? "Decline request" : "Cancel order", role: .destructive) { store.updateOrder(orderID, patch: ["status": "cancelled"]) }
                    Button(order?.deliveryRequest != nil && order?.seller == owner && order?.status != "requested" ? "Keep the job" : "Keep order", role: .cancel) { }
                } message: {
                    if let paidQuestion { Text(paidQuestion.detail) }
                }
                .onChange(of: store.snapshot.publicKey) { _ in dismiss() }
                // The buyer may have taken the money back since.
                .task(id: watchedMoney) {
                    guard watchedMoney != nil, !store.demo else { return }
                    while !Task.isCancelled { store.checkMoney(orderID); if let owes = order?.courierOwes { store.checkMoney(owes) }; try? await Task.sleep(nanoseconds: 31_000_000_000) }
                }
                // Paid again, that money is on its way and no longer back.
                .onChange(of: currentMoney?.token) { token in if let token, token != tookBack { tookBack = nil } }
                // What went wrong was about the order as it was then.
                .onChange(of: stage(for: order)) { _ in if !wallet.busy { wallet.error = nil } }
                // What the next step has said once must not come back when the step moves on.
                .onChange(of: order?.nextStep?.gone == true && wallet.error != nil && !wallet.busy) { if $0 { wallet.error = nil } }
                .onAppear { store.readOrderUpdates(orderID) }
                .onChange(of: store.snapshot.revision) { _ in store.readOrderUpdates(orderID) }
        }
    }
    private func pages(for order: MarketOrder?) -> OrderDetailPages {
        OrderDetailPages(orderID: orderID, order: order, editingRoute: $editingRoute, addingPickup: $addingPickup, arrangingDelivery: $arrangingDelivery,
                         paying: $paying, requestingPayment: $requestingPayment, chatAbout: $chatAbout, relatedOrder: $relatedOrder, profile: $profile)
    }
    /// Money on the way that is this person's to collect or to take back.
    private func money(_ order: MarketOrder) -> CashuPayment? {
        guard let messageID = order.moneyMessage else { return nil }
        let peer = order.other(owner)
        return store.snapshot.conversations.first { $0.id == peer }?.messages.first { $0.id == messageID }?.cashu
    }
    /// The message with money that this seller has not collected yet.
    private var uncollectedPayment: String? { order?.moneyMessage }
    /// Also a refund that this seller sent: only looking tells that it was collected.
    /// And what a courier sent back, which another device of theirs may have collected.
    private var watchedMoney: String? { uncollectedPayment ?? (order?.nextStep?.key == "refund-sent" ? orderID : order?.courierOwes) }
    /// The order's state, what is asked for it and the newest payment code sent about it.
    private func stage(for order: MarketOrder?) -> [String?] {
        let news = order.flatMap { current in
            store.snapshot.conversations.first { $0.id == current.other(owner) }?.messages.last { $0.orderId == orderID && $0.cashu != nil }
        }
        return [order?.status, order?.payment?.status, order?.payment?.amount, news?.id]
    }
    /// What arrived counts, also when another amount was asked for meanwhile: that much goes back if the order is cancelled.
    private func received(_ order: MarketOrder, _ paid: CashuPayment?) {
        guard let payment = order.payment else { return }
        store.updateOrder(order.id, patch: ["payment": ["mint": payment.mint, "amount": paid?.amount ?? payment.amount, "unit": payment.unit, "status": "received"]])
    }
    private func collect(_ order: MarketOrder) {
        guard let payment = money(order) else { chatAbout = OrderSelection(id: order.id); return }
        uncollected = true
        // Only the seller says that an order is paid. A buyer collects what came back.
        withWallet(order) { wallet.collect(material: $0, token: payment.token, mint: payment.mint) { uncollected = false; if order.seller == owner { received(order, payment) } } }
    }
    private func takeBack(_ order: MarketOrder) {
        guard let payment = money(order) else { return }
        withWallet(order) { wallet.takeBack(material: $0, token: payment.token, mint: payment.mint) { tookBack = payment.token } }
    }
    private func bringBack(_ order: MarketOrder) {
        guard let payments = order.unsent?.map(\.requestId) else { return }
        withWallet(order) { wallet.bringBack(material: $0, payments: payments) { tookBack = "" } }
    }
    private func withWallet(_ order: MarketOrder, _ move: @escaping (WalletCredentials.Material) -> Void) {
        wallet.found = { store.foundMoney($0, came: $1, orderID: order.id) }
        wallet.collecting = { store.collectingMoney($0) }
        wallet.stopped = { store.paymentStopped($0, over: $1) }
        let expectedOwner = owner
        Task {
            do {
                let creds = try await store.loadWalletCredentials()
                guard store.snapshot.publicKey == expectedOwner else { return }
                move(creds)
            } catch {
                if store.snapshot.publicKey == expectedOwner { wallet.error = error.localizedDescription }
            }
        }
    }
    /// Asks for the agreed price at the usual service, unless that takes no new money now: then the seller chooses.
    private func ask(_ order: MarketOrder, _ sats: UInt64, accept: Bool) {
        let mints = PaymentMints.shared
        func request() {
            asking = false
            let mint = order.testPriced ? mints.play : mints.preferred
            if mints.isClosed(mint) { requestingPayment = true } else { store.updateOrder(order.id, patch: OrderPaymentRequestView.patch(mint, sats)) }
        }
        asking = true
        Task {
            await mints.check()
            if accept { store.updateOrder(order.id, patch: ["status": "accepted"]) { if $0 { request() } else { asking = false } } } else { request() }
        }
    }
    private func messageButton(_ order: MarketOrder) -> some View {
        Button { message(order) } label: { Label("Message", systemImage: "bubble.left.fill") }.marketFont(size: 14, weight: .medium).disabled(busy)
    }
    private func message(_ order: MarketOrder) { store.command(["type": "contact", "author": order.other(owner)]) { if $0 { chatAbout = OrderSelection(id: order.id) } } }
    private func finish(_ order: MarketOrder) { store.updateOrder(order.id, patch: ["status": "delivered"]) }
    private func run(_ action: MarketOrderAction, _ order: MarketOrder) {
        switch action.id {
        case "accept": store.updateOrder(order.id, patch: ["status": "accepted"])
        case "accept-ask", "ask": if let sats = order.askSats { ask(order, sats, accept: action.id == "accept-ask") }
        case "send": store.updateOrder(order.id, patch: ["status": "in-transit"])
        case "finish": if order.finishQuestion != nil { finishing = true } else { finish(order) }
        case "cancel": cancelling = true
        case "book-courier": arrangingDelivery = true
        case "pickup-address": addingPickup = true
        case "request-payment", "change-payment": requestingPayment = true
        // The same again; the core names the payment that never came.
        case "ask-again": wallet.error = nil; if let due = order.payment, let sats = UInt64(due.amount) { store.updateOrder(order.id, patch: OrderPaymentRequestView.patch(due.mint, sats)) }
        case "close-listing": takingDown = true
        case "already-paid": store.archiveOrder(order) { if $0 { dismiss() } }
        case "confirm-payment", "confirm-collected": confirmingPayment = true
        case "confirm-here": received(order, money(order))
        case "collect": collect(order)
        case "pay", "send-back": paying = OrderSelection(id: order.id, finish: action.label.hasPrefix("Finish"))
        case "take-back": takeBack(order)
        case "bring-back": bringBack(order)
        case "message": message(order)
        case "book-again" where store.bookAgain(order): break
        case "find-other", "book-again": store.findOther((order.deliveryRequest?.passengers != nil || store.snapshot.listings.first { $0.id == order.items.first?.id }?.transportType == .passenger ? NativeTransportType.passenger : .parcel).searchWord)
        case "message-courier": if let job = store.snapshot.orders.courierJob(of: order) { message(job) }
        case "collected": store.command(["type": "acknowledge_order_pickup", "order_id": order.id])
        case "confirm-handover": store.command(["type": "confirm_order_pickup", "order_id": order.id])
        case "open-delivery": relatedOrder = order.deliveryOrderId.map { OrderSelection(id: $0) }
        // Nothing but the payment is left to do on that delivery's own page.
        case "open-owed" where owedJob(order)?.nextStep?.key == "pay": paying = order.courierOwes.map { OrderSelection(id: $0) }
        case "open-owed": relatedOrder = order.courierOwes.map { OrderSelection(id: $0) }
        case "take-back-owed": owedJob(order).map(takeBack)
        case "collect-owed": owedJob(order).map(collect)
        case "open-source": relatedOrder = order.sourceOrderId.map { OrderSelection(id: $0) }
        default: break
        }
    }
    /// The delivery whose courier dropped out and still has this person's money.
    private func owedJob(_ order: MarketOrder) -> MarketOrder? { store.snapshot.orders.first { $0.id == order.courierOwes } }
    /// Only actions this version can carry out are shown.
    private static let known: Set = ["close-listing", "accept", "accept-ask", "ask", "send", "finish", "cancel", "book-courier", "pickup-address", "request-payment", "change-payment", "ask-again", "confirm-here", "already-paid", "confirm-payment", "confirm-collected", "collect", "pay", "take-back", "bring-back", "send-back", "message", "message-courier", "find-other", "book-again", "collected", "confirm-handover", "open-delivery", "open-owed", "take-back-owed", "collect-owed", "open-source"]
    private func label(_ action: MarketOrderAction, _ order: MarketOrder) -> String {
        let due = order.payment.map { CashuPayment(testOnly: nil, token: "", amount: $0.amount, mint: $0.mint, unit: $0.unit, status: "") }
        func amount(_ payment: CashuPayment) -> String { UInt64(payment.amount).map { NativeWalletUnits.amount($0, mint: payment.mint) } ?? payment.formattedAmount }
        switch action.id {
        case "collect": if let money = money(order) { return "Collect " + amount(money) }
        case "take-back": if let money = money(order) { return "Take back " + amount(money) }
        case "bring-back":
            if let unsent = order.unsent, unsent.count == 1 { return "Take back " + amount(CashuPayment(testOnly: nil, token: "", amount: unsent[0].amount, mint: unsent[0].mint, unit: "sat", status: "")) }
        // One that was cut off is finished, and says so.
        case "send-back": if let due, action.label.hasPrefix("Send") { return "Send back " + amount(due) }
        case "pay": if let due, action.label == "Pay" { return "Pay " + amount(due) }
        case "accept-ask", "ask":
            if let sats = order.askSats { return (action.id == "ask" ? "Ask for " : "Accept and ask for ") + NativeMoney.sats(sats, test: order.testPriced) + (order.askWorth.map { " (" + $0 + ")" } ?? "") }
        default: break
        }
        return action.label
    }
    @ViewBuilder private func buttons(_ order: MarketOrder, other: Bool) -> some View {
        ForEach((order.actions ?? []).filter { ($0.other ?? false) == other && Self.known.contains($0.id) && !($0.id == "close-listing" && order.status == "delivered") && ($0.id != "confirm-collected" || uncollected && !wallet.busy) }) { action in
            if other {
                Button(label(action, order), role: action.id == "cancel" ? .destructive : nil) { run(action, order) }.marketFont(size: 14, weight: .medium).disabled(busy).accessibilityIdentifier("order.\(action.id)")
            } else {
                Button { run(action, order) } label: { Text(label(action, order)) }.buttonStyle(PrimaryButton(dark: action.primary ?? false)).disabled(busy).accessibilityIdentifier("order.\(action.id)")
            }
        }
    }

    @ViewBuilder private func detail(_ order: MarketOrder) -> some View {
        let seller = order.seller == owner, participant = seller || order.buyer == owner
        let other = seller ? order.buyer : order.seller
        let held = order.held ?? false
        VStack(alignment: .leading, spacing: 21) {
            VStack(alignment: .leading, spacing: 9) {
                Text(order.title.isEmpty ? "Order" : order.title).marketFont(size: 28, weight: .medium)
                HStack { Text(order.statusLabel).fontWeight(.semibold); Spacer(); Text(Date(timeIntervalSince1970: Double(order.createdAt)), format: .dateTime.day().month().hour().minute()).foregroundStyle(MarketTheme.muted) }.marketFont(size: 13)
            }
            prices(order)
            // Whoever decides reads what is asked for before the button that accepts it.
            let deciding = seller && order.status == "requested"
            if mapFirst(order) { live(order) }
            if deciding && (order.route != nil || !order.note.isEmpty) {
                VStack(alignment: .leading, spacing: 6) {
                    if let route = order.route { Text([order.live?.title, route].compactMap { $0 }.joined(separator: " · ")).marketFont(size: 16, weight: .semibold) }
                    if !order.note.isEmpty { Text(order.note).marketFont(size: 15).lineSpacing(4) }
                }.fixedSize(horizontal: false, vertical: true)
            }
            let step = step(order, held: held)
            if let step { stepCard(step, order: order) }
            if participant && order.escrowTradeId != nil && !store.demo { OrderEscrowSection(order: order, waiting: self.step(order, held: order.held ?? false) == nil ? order.nextStep : nil) { sentAgain = $0 }.id(order.id) }
            if step == nil { stepBody(order) }
            if order.status == "delivered", (order.actions ?? []).contains(where: { $0.id == "close-listing" }) { stillForSale(order) }
            if order.status == "delivered" && participant && !store.demo { ReviewsView(target: other) }
            if order.sync == "queued" { Text("Update saved. Waiting to reach the other people in this order.").marketFont(size: 12).foregroundStyle(MarketTheme.muted) }
            MarketInlineError()
            if tookBack != nil && money(order) == nil { Text("What you took back is in your wallet.").marketFont(size: 14).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("tookBack") }
            // The next step says it already when the money is gone.
            if let error = wallet.error, order.nextStep?.gone != true { Text(error).marketFont(size: 13).foregroundStyle(.red) }
            if order.escrowTradeId == nil, let payment = order.payment { orderPayment(payment, order: order) }
            arrival(order)
            VStack(alignment: .leading, spacing: 14) {
                Button { profile = OrderSelection(id: other) } label: { UserRow(person: store.snapshot.people[other] ?? .unnamed(other), subtitle: other == order.buyer ? (order.deliveryRequest == nil ? "Buyer" : "Customer") : order.deliveryRequest?.who ?? "Seller") }.buttonStyle(.plain)
                if participant, !(order.actions ?? []).contains(where: { $0.id == "message" }) { messageButton(order) }
                if let courier = courier(order) {
                    Button { profile = OrderSelection(id: courier) } label: { UserRow(person: store.snapshot.people[courier] ?? .unnamed(courier), subtitle: "Courier") }.buttonStyle(.plain)
                    // Only whoever booked them can write to them.
                    if let job = store.snapshot.orders.courierJob(of: order), job.seller == courier, !(order.actions ?? []).contains(where: { $0.id == "message-courier" }) { messageButton(job) }
                }
            }
            if !order.note.isEmpty && !deciding { Text(order.note).marketFont(size: 15).lineSpacing(4) }
            delivery(order, seller: seller, participant: participant)
            if !store.demo && !held && order.showsPickupReceipt { OrderHandoffActions(order: order, receipt: true).id(order.id) }
            buttons(order, other: true)
            if order.terminal, order.archived || order.archiveQuestion != nil || !order.moneyWaits { Button(order.archived ? "Restore order" : "Archive order") { if !order.archived, order.archiveQuestion != nil { archiving = true } else { store.archiveOrder(order) { if $0 { dismiss() } } } }.buttonStyle(PrimaryButton(dark: false)).disabled(store.busy) }
        }.padding(24)
    }
    private func courier(_ order: MarketOrder) -> String? {
        store.snapshot.orders.first { $0.id == order.deliveryOrderId }?.seller ?? order.pickupAuthorization?.courierPubkey
    }
    @ViewBuilder private func prices(_ order: MarketOrder) -> some View {
        if order.lines.count == 1, let item = order.items.first {
            VStack(alignment: .leading, spacing: 5) {
                let total = order.headline(NativeWalletUnits.isTest)
                if !total.isEmpty { Text(total).marketFont(size: 22, weight: .semibold) }
                if item.quantity > 1 { Text("\(item.quantity) × \(order.formattedPrice) each").font(.caption).foregroundStyle(MarketTheme.muted) }
                else if order.displayPrice != nil { Text(item.formattedPrice).font(.caption).foregroundStyle(MarketTheme.muted) }
                if let people = order.deliveryRequest?.people { Text(people).marketFont(size: 16, weight: .medium).accessibilityIdentifier("ridePeople") }
            }
        } else {
            ForEach(order.items) { item in
                HStack { Text("\(item.quantity) × \(item.title)").marketFont(size: 16, weight: .medium); Spacer(); Text(item.lineFormattedPrice).marketFont(size: 15) }
            }
            if let delivery = order.delivery {
                HStack { Text("Delivery").marketFont(size: 16, weight: .medium); Spacer(); Text(delivery.item.formattedPrice).marketFont(size: 15) }.accessibilityElement(children: .combine).accessibilityIdentifier("orderDeliveryCost")
            }
            HStack(alignment: .firstTextBaseline) {
                Text("Total").marketFont(size: 16, weight: .semibold); Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    Text(order.formattedTotal).marketFont(size: 20, weight: .semibold)
                    if let total = order.itemsTotal, order.displayPrice != nil, total != order.formattedPrice { Text("≈ \(order.formattedPrice)").font(.caption).foregroundStyle(MarketTheme.muted) }
                }
            }
        }
    }
    /// The courier or driver on their own job, on the route the customer asked for.
    private func leg(_ order: MarketOrder) -> MarketShipmentStop? {
        guard order.deliveryRequest != nil, order.seller == owner, ["accepted", "in-transit"].contains(order.status), order.shipment.stops.map(\.id) == ["pickup", "destination"] else { return nil }
        return order.shipment.stops[order.status == "accepted" ? 0 : 1]
    }
    /// Whoever brings the order themselves shares the way next to their next step.
    private func sharesInStep(_ order: MarketOrder) -> Bool {
        store.snapshot.liveLocationSupported && order.shareTo != nil && (leg(order) != nil || order.shipment.stops.isEmpty)
    }
    /// A protected payment shows its own step; collecting and delivering are this page's.
    private func step(_ order: MarketOrder, held: Bool) -> MarketNextStep? {
        let covered = order.escrowTradeId != nil && order.nextStep?.apart != true && (order.nextStep?.protected == true || held && order.status != "in-transit")
        return covered ? nil : order.nextStep
    }
    /// Asked once the sale is done, so nobody takes a listing down that has more to sell.
    private func stillForSale(_ order: MarketOrder) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            Text("Is \(order.items.first?.title ?? "it") still for sale?").marketFont(size: 17, weight: .semibold)
            Text("People can order it until you take the listing down. Orders you already have stay open.").marketFont(size: 14).foregroundStyle(MarketTheme.muted)
            Button { takeDown(order) } label: { Text("Take the listing down") }.buttonStyle(PrimaryButton(dark: false)).disabled(busy).accessibilityIdentifier("order.close-listing")
        }
    }
    private func takeDown(_ order: MarketOrder?) { if let item = order?.items.first { store.command(["type": "close", "id": item.id]) } }
    /// What happens now, whose turn it is, and the button for it.
    private func stepCard(_ step: MarketNextStep, order: MarketOrder) -> some View {
        VStack(alignment: .leading, spacing: 13) {
            Text(step.title).marketFont(size: 20, weight: .semibold).accessibilityIdentifier("orderNextStep")
            Text(step.detail).marketFont(size: 14).foregroundStyle(MarketTheme.muted)
            stepBody(order)
        }.padding(18).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
            .overlay { RoundedRectangle(cornerRadius: 20).stroke(step.yours ? MarketTheme.action : MarketTheme.line, lineWidth: step.yours ? 2 : 1) }
    }
    @ViewBuilder private func stepBody(_ order: MarketOrder) -> some View {
        if let leg = leg(order) {
            HStack(alignment: .top) {
                Text(leg.address.isEmpty ? leg.label : leg.address).marketFont(size: 15, weight: .semibold); Spacer(minLength: 10)
                if let url = navigationURL(leg.address, leg.coordinates) { Link("Directions", destination: url).marketFont(size: 14, weight: .semibold) }
            }
        }
        if let code = order.pickupCode {
            VStack(alignment: .leading, spacing: 3) { Text("Pickup code").font(.caption).foregroundStyle(MarketTheme.muted); Text(code).marketFont(size: 26, weight: .bold, design: .monospaced).textSelection(.enabled) }.accessibilityElement(children: .combine)
        }
        buttons(order, other: false)
        if !store.demo && !(order.held ?? false) && (order.scansPickup || !order.currentHandoffs.isEmpty) { OrderHandoffActions(order: order).id(order.id) }
        if let hint = order.codeHint, !(order.held ?? false) { Text(hint).font(.footnote).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true) }
        if sharesInStep(order) { OrderLocationSharing(order: order, active: !sheetOpen) }
    }
    /// The map comes first while someone is on the way, also while the next position is awaited. Whoever decides on a
    /// trip has the answer first.
    private func mapFirst(_ order: MarketOrder) -> Bool {
        guard order.live != nil, order.seller != owner || order.status != "requested" else { return false }
        return order.live?.map.location != nil || ["requested", "in-transit"].contains(order.status)
    }
    @ViewBuilder private func live(_ order: MarketOrder) -> some View {
        if let live = order.live {
            VStack(alignment: .leading, spacing: 12) {
                if let title = live.title {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(title).marketFont(size: 26, weight: .semibold).accessibilityIdentifier("orderLiveArrival")
                        let planned = order.shipment.eta.flatMap { $0 > Int64(Date().timeIntervalSince1970) ? "Planned for " + Date(timeIntervalSince1970: Double($0)).formatted(date: .omitted, time: .shortened) : nil }
                        Text([live.detail.map { $0 + " · Estimated from the distance" }, planned].compactMap { $0 }.joined(separator: " · ")).marketFont(size: 13).foregroundStyle(MarketTheme.muted)
                    }
                }
                ShipmentMapView(route: live.map).frame(height: 260).clipShape(RoundedRectangle(cornerRadius: 20))
            }
        }
    }
    /// The time the seller or carrier set. A live position says more.
    @ViewBuilder private func arrival(_ order: MarketOrder) -> some View {
        if order.live?.title == nil, let eta = order.shipment.eta, ["accepted", "in-transit"].contains(order.status) {
            TimelineView(.periodic(from: arrivalClockStart, by: 15)) { context in
                if let estimate = marketArrivalEstimate(eta: eta, status: order.status, now: Int64(context.date.timeIntervalSince1970)) {
                    VStack(alignment: .leading, spacing: 5) {
                        Text("Estimated arrival").marketFont(size: 12).foregroundStyle(MarketTheme.muted)
                        Text(estimate).marketFont(size: 28, weight: .semibold)
                        Text(Date(timeIntervalSince1970: Double(eta)).formatted(date: .abbreviated, time: .shortened)).marketFont(size: 13).foregroundStyle(MarketTheme.muted)
                    }
                }
            }
        }
        if !mapFirst(order) { live(order) }
    }
    private func place(_ title: String, _ address: String, _ coordinates: [Double]?, directions: Bool) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(title).font(.headline); Text(address).marketFont(size: 15).textSelection(.enabled)
            if directions, let url = navigationURL(address, coordinates) { Link(destination: url) { Label("Directions", systemImage: "arrow.triangle.turn.up.right.diamond.fill") }.marketFont(size: 14, weight: .semibold) }
        }
    }
    @ViewBuilder private func delivery(_ order: MarketOrder, seller: Bool, participant: Bool) -> some View {
        let booked = courier(order) != nil, open = ["accepted", "in-transit"].contains(order.status)
        // Where the buyer or their courier comes to: an address, not a stop on anyone's route.
        let address = [MarketFulfillment.pickup.rawValue, MarketFulfillment.buyerCourier.rawValue].contains(order.fulfillment ?? "") && order.shipment.stops.count == 1
            && order.shipment.stops[0].courierPubkey == nil && order.shipment.trackingUrl == nil ? order.shipment.stops[0] : nil
        if participant, !booked, let value = order.fulfillment, let choice = MarketFulfillment(rawValue: value) {
            Label(choice.label(buyer: order.buyer == owner), systemImage: choice == .pickup ? "shippingbox.fill" : "truck.box.fill").font(.subheadline)
        }
        if let address {
            place("Pickup address", address.address.isEmpty ? address.label : address.address, address.coordinates, directions: order.isPickup && order.buyer == owner && !order.terminal)
            if seller && order.status == "accepted" { Button("Change address") { addingPickup = true }.marketFont(size: 14, weight: .medium) }
        }
        if let destination = order.deliverTo { place("Deliver to", destination.address, destination.coordinates, directions: seller && !booked && !order.terminal) }
        if let request = order.deliveryRequest, order.shipment.stops.isEmpty {
            VStack(alignment: .leading, spacing: 8) { Text("Requested route").font(.headline); Text("Pickup · " + request.pickup.address); Text("Destination · " + request.destination.address) }.marketFont(size: 15)
        }
        if address == nil {
            ForEach(Array(order.shipment.stops.enumerated()), id: \.element.id) { index, stop in stopView(stop, number: index + 1, order: order, seller: seller) }
        }
        if let tracking = order.shipment.trackingLink { Link(destination: tracking) { Label("Track delivery", systemImage: "arrow.up.right.square") }.marketFont(size: 14, weight: .medium) }
        if seller && open && !booked && leg(order) == nil && address == nil && !(order.actions ?? []).contains(where: { $0.id == "pickup-address" }) {
            Button(order.shipment.stops.isEmpty && order.shipment.trackingUrl == nil ? "Add delivery details or tracking" : "Edit route") { editingRoute = true }.marketFont(size: 14, weight: .medium).disabled(busy).accessibilityIdentifier("editOrderDelivery")
        }
        if order.shareTo != nil && !sharesInStep(order) && store.snapshot.liveLocationSupported { OrderLocationSharing(order: order, active: !sheetOpen) }
    }
    private func orderPayment(_ payment: MarketOrderPayment, order: MarketOrder) -> some View {
        let amount = UInt64(order.refunded ?? payment.amount) ?? 0, rate = store.snapshot.satsDisplayPrice
        let display = NativeMoney.display(sats: amount, currency: store.snapshot.settings.currency, testOnly: NativeWalletUnits.isTest(payment.mint), rate: rate?.amount, rateCurrency: rate?.currency, stale: rate?.stale ?? false)
        let exact = NativeWalletUnits.amount(amount, mint: payment.mint)
        return VStack(alignment: .leading, spacing: 9) {
            Text(order.paymentTitle ?? "Payment").font(.headline).accessibilityIdentifier("orderPaymentTitle")
            Text(display).font(.title2.weight(.semibold)); Text((exact == display ? "" : exact + " · ") + NativeWalletUnits.mintName(payment.mint)).font(.caption).foregroundStyle(MarketTheme.muted)
            if order.status == "cancelled", let paid = UInt64(payment.amount), amount < paid {
                Text("\(order.buyer == owner ? "You" : "They") paid \(NativeWalletUnits.amount(paid, mint: payment.mint)). Payment fees took the rest.").accessibilityIdentifier("orderRefundLess")
            }
            if let agreed = order.agreedSats {
                let shown = NativeMoney.display(sats: agreed, currency: store.snapshot.settings.currency, testOnly: NativeWalletUnits.isTest(payment.mint), rate: rate?.amount, rateCurrency: rate?.currency, stale: rate?.stale ?? false), whole = NativeWalletUnits.amount(agreed, mint: payment.mint)
                Text("The order comes to \(shown == whole ? whole : shown + " · " + whole).").accessibilityIdentifier("orderAgreed")
            }
            if let changed = order.changedAsk {
                let asked = NativeWalletUnits.amount(changed, mint: payment.mint), other = store.snapshot.people[order.buyer == owner ? order.seller : order.buyer]?.displayName ?? "The other person"
                Text(order.buyer == owner ? "\(other) now asks for \(asked). You had already sent this." : "You now ask for \(asked). \(other) had already sent this.").accessibilityIdentifier("orderAskChanged")
            } else if let whole = order.wholeSats {
                Text("The order comes to \(NativeWalletUnits.amount(whole, mint: payment.mint)). " + (order.buyer == owner ? "You are asked for less, and won’t owe the rest." : "You asked for less, so they won’t owe you the rest.")).accessibilityIdentifier("orderAsksLess")
            }
            if NativeWalletUnits.isTest(payment.mint) { Text("Test money · no bitcoin value").font(.caption).foregroundStyle(MarketTheme.muted) }
        }
    }
    @ViewBuilder private func stopView(_ stop: MarketShipmentStop, number: Int, order: MarketOrder, seller: Bool) -> some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack(alignment: .top, spacing: 12) {
                Group { if stop.status == "completed" { Image(systemName: "checkmark.circle.fill") } else { Text("\(number)").fontWeight(.semibold).dynamicTypeSize(...DynamicTypeSize.xLarge) } }.frame(width: 28, height: 28).background(MarketTheme.mint, in: Circle())
                VStack(alignment: .leading, spacing: 5) {
                    Text(stop.label.isEmpty ? "Stop \(number)" : stop.label).marketFont(size: 16, weight: .semibold)
                    if !stop.address.isEmpty { Text(stop.address).marketFont(size: 13).foregroundStyle(MarketTheme.muted) }
                    if !order.terminal || stop.status != "pending" { Text(stop.statusLabel).marketFont(size: 11).foregroundStyle(MarketTheme.muted) }
                }
                Spacer(minLength: 0)
            }
            if let courier = stop.courierPubkey {
                Button { profile = OrderSelection(id: courier) } label: { UserRow(person: store.snapshot.people[courier] ?? .unnamed(courier), subtitle: order.deliveryRequest?.who ?? "Courier", size: 30) }.buttonStyle(.plain)
            }
            if leg(order) == nil && ["accepted", "in-transit"].contains(order.status) && stop.status != "completed" && (seller || stop.courierPubkey == owner) {
                if let url = navigationURL(stop.address, stop.coordinates) { Link(destination: url) { Label("Directions", systemImage: "arrow.triangle.turn.up.right.diamond.fill") }.marketFont(size: 13, weight: .semibold) }
                Button(stop.status == "pending" ? "Mark arrived" : number == order.shipment.stops.count ? "Complete delivery" : "Complete stop") {
                    store.updateOrder(orderID, patch: ["stopId": stop.id, "status": stop.status == "pending" ? "arrived" : "completed"])
                }.marketFont(size: 13, weight: .semibold).disabled(busy)
            }
        }.padding(17).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 19))
    }
}

/// The pages an order opens.
private struct OrderDetailPages: ViewModifier {
    @EnvironmentObject private var store: MarketStore
    let orderID: String
    let order: MarketOrder?
    @Binding var editingRoute: Bool
    @Binding var addingPickup: Bool
    @Binding var arrangingDelivery: Bool
    @Binding var paying: OrderSelection?
    @Binding var requestingPayment: Bool
    @Binding var chatAbout: OrderSelection?
    @Binding var relatedOrder: OrderSelection?
    @Binding var profile: OrderSelection?
    func body(content: Content) -> some View {
        content
            .marketPage(isPresented: $arrangingDelivery) { if let order { OrderArrangeDeliveryView(order: order).marketSheetScope() } }
            .marketPage(item: $chatAbout) { about in if let order = store.snapshot.orders.first(where: { $0.id == about.id }) { let peer = order.seller == store.snapshot.publicKey ? order.buyer : order.seller; ConversationView(conversation: store.snapshot.conversations.first(where: { $0.id == peer }) ?? MarketConversation(id: peer, name: "Conversation", messages: []), context: .order(order.id), threadKey: "order:" + order.id).marketSheetScope() } }
            .marketPage(isPresented: $requestingPayment) { if let order { OrderPaymentRequestView(order: order).marketSheetScope() } }
            .marketPage(item: $paying) { value in NativeOrderPaymentView(orderID: value.id, finish: value.finish).marketSheetScope() }
            .marketPage(isPresented: $addingPickup) { if let order { OrderPickupPlaceView(order: order).marketSheetScope() } }
            .marketPage(isPresented: $editingRoute) { if let order { OrderRouteEditor(order: order).marketSheetScope() } }
            .marketPage(item: $relatedOrder) { value in OrderDetailView(orderID: value.id).marketSheetScope() }
            .marketPage(item: $profile) { value in AuthorProfileView(author: value.id).marketSheetScope() }
    }
}

/// Where the buyer or their courier picks the order up.
struct OrderPickupPlaceView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    let order: MarketOrder
    @State private var place: MarketDeliveryPlace
    @State private var error: String?
    init(order: MarketOrder) {
        self.order = order
        let current = order.shipment.stops.first
        _place = State(initialValue: MarketDeliveryPlace(label: "Pickup address", address: current?.address ?? "", coordinates: current?.coordinates))
    }
    var body: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    PrivateDeliveryPlaceField(place: $place, near: PlaceNear(store.snapshot.used?.pickup?.coordinates))
                    Text("Only \(order.isPickup ? "the buyer sees" : "the buyer and their courier see") this. Add opening hours or directions to the same line.").marketFont(size: 13).foregroundStyle(MarketTheme.muted)
                    if let error { Text(error).marketFont(size: 13).foregroundStyle(.red) }
                    MarketInlineError()
                    Button("Save address") { save() }.buttonStyle(PrimaryButton()).disabled(store.busy || store.demo).accessibilityIdentifier("savePickupAddress")
                }.padding(24).onAppear {
                    if place.address.isEmpty, let last = store.snapshot.used?.pickup { place.address = last.address; place.coordinates = last.coordinates }
                }
            }.background(MarketTheme.paper).foregroundStyle(MarketTheme.ink).navigationTitle("Pickup address").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { dismiss() } } }
        }
    }
    private func save() {
        do {
            var stop = try place.projection()
            stop["id"] = order.shipment.stops.first?.id ?? "pickup"; stop["label"] = "Pickup"; stop["status"] = order.shipment.stops.first?.status ?? "pending"
            error = nil
            var shipment: [String: Any] = ["stops": [stop]]
            shipment["eta"] = order.shipment.eta; shipment["trackingUrl"] = order.shipment.trackingUrl
            store.updateOrder(order.id, patch: ["shipment": shipment]) { if $0 { dismiss() } }
        } catch { self.error = error.localizedDescription }
    }
}

private func navigationURL(_ address: String, _ coordinates: [Double]?) -> URL? {
    let destination: String
    if let point = coordinates, MarketShipment.validCoordinates(point) { destination = "\(point[1]),\(point[0])" }
    else { destination = address.trimmingCharacters(in: .whitespacesAndNewlines) }
    guard !destination.isEmpty else { return nil }
    var url = URLComponents(string: "https://maps.apple.com/")!
    url.queryItems = [URLQueryItem(name: "daddr", value: destination), URLQueryItem(name: "dirflg", value: "d")]
    return url.url
}
