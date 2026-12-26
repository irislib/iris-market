import SwiftUI
import WebKit
import CryptoKit

/// Protected payments that are not part of an order, in the inbox or a chat.
struct EscrowInboxCards: View {
    @EnvironmentObject private var store: MarketStore
    @State private var selected: String?
    var peer: String? = nil
    var listing: String? = nil
    private func name(_ key: String?) -> String? { key.map { (store.snapshot.people[$0] ?? .unnamed($0)).name } }
    private var trades: [EscrowCard] {
        let snapshot = store.snapshot
        return snapshot.unorderedTrades.filter { card in
            let d = card.deal
            if peer == nil && d.provider == snapshot.publicKey { return false }
            if let peer, ![d.buyer, d.seller, d.provider].contains(peer) { return false }
            if let listing, let id = d.listingId, listing != id && listing != "30402:" + id { return false }
            return true
        }
    }
    var body: some View {
        ForEach(trades) { card in
            let amount = card.deal.sats.map { NativeWalletUnits.amount($0, mint: card.deal.mint ?? "") }
            Button { store.sawTrade(card.id); selected = card.id } label: {
                Label(["Protected payment", card.deal.title, amount, card.standing(for: store.snapshot.publicKey, name: name)].compactMap { $0 }.joined(separator: " · "), systemImage: "lock.shield.fill").multilineTextAlignment(.leading)
            }
        }
        .escrowTradePage($selected)
        .onChange(of: selected) { [selected] _ in if let selected { store.sawTrade(selected) } }
    }
}

/// What a provider settles for others: what needs them first, then the rest.
struct EscrowJobsList: View {
    @EnvironmentObject private var store: MarketStore
    @State private var selected: String?
    private func name(_ key: String?) -> String? { key.map { (store.snapshot.people[$0] ?? .unnamed($0)).name } }
    var body: some View {
        let jobs = store.snapshot.escrowJobs
        LazyVStack(alignment: .leading, spacing: 12) {
            if jobs.isEmpty {
                MarketEmptyState(symbol: "lock.shield.fill", title: "No escrow jobs yet", description: "Private invitations to provide escrow appear here. You choose which jobs to accept.")
            }
            section("Invitations", jobs.filter { !$0.joined && !$0.past })
            section("In progress", jobs.filter { $0.joined && !$0.past })
            section("Past jobs", jobs.filter(\.past))
        }.escrowTradePage($selected)
    }
    @ViewBuilder private func section(_ title: String, _ jobs: [EscrowCard]) -> some View {
        if !jobs.isEmpty {
            Text(title).marketFont(size: 13).foregroundStyle(MarketTheme.muted)
            // A lazy list keeps the row it once drew for an id, so a job that moved on needs another one.
            ForEach(jobs, id: \.rowID) { job in
                Button { selected = job.id } label: { row(job) }.buttonStyle(.plain)
            }
        }
    }
    private func row(_ job: EscrowCard) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 15) {
                Text(job.deal.title ?? "Protected payment").marketFont(size: 17, weight: .semibold).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                if let sats = job.deal.sats { Text(NativeWalletUnits.amount(sats, mint: job.deal.mint ?? "")).marketFont(size: 16, weight: .medium) }
            }
            HStack {
                Text([name(job.deal.buyer), name(job.deal.seller)].compactMap { $0 }.joined(separator: " · ")).foregroundStyle(MarketTheme.muted).lineLimit(1)
                Spacer()
                if !job.needsProvider { Text(job.progress(for: store.snapshot.publicKey, name: name)).lineLimit(1).layoutPriority(1) }
            }.marketFont(size: 12)
            if job.needsProvider {
                Label(job.joined ? "They need your help" : "Accept or decline", systemImage: "arrow.right.circle.fill").marketFont(size: 13, weight: .semibold)
            }
        }.padding(18).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
    }
}

private extension View {
    func escrowTradePage(_ selected: Binding<String?>) -> some View {
        marketPage(isPresented: Binding(get: { selected.wrappedValue != nil }, set: { if !$0 { selected.wrappedValue = nil } })) {
            if let id = selected.wrappedValue { MarketplaceEscrowView(tradeID: id).marketSheetScope() }
        }
    }
}

struct EscrowCheckout: Identifiable {
    let id = UUID()
    let quantity: Int
    let note: String
    var delivery: MarketDeliveryRequest?
    var resumeOrder: MarketOrder?
    var fulfillment: MarketFulfillment?
    var deliverTo: MarketDeliveryPlace?
    var consumeBasket = false
    /// The buyer asked for another provider than the suggested one.
    var choosesProvider = false
    /// The one this order was sent with before, who said no or never answered.
    var without: String?

    var selection: [String: Any] {
        var value: [String: Any] = ["quantity": quantity, "note": note]
        if choosesProvider { value["choose"] = true }
        if let without { value["without"] = without }
        // Delivery is part of the price when the seller brings the order.
        if let way = resumeOrder?.fulfillment ?? fulfillment?.rawValue { value["fulfillment"] = way }
        if let resumeOrder {
            value["resume"] = true
            value["provider"] = resumeOrder.escrowProvider
        }
        return value
    }
}

struct MarketplaceEscrowView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    var listingID: String? = nil
    var tradeID: String? = nil
    var checkout: EscrowCheckout?
    /// The order this checkout created.
    var created: Binding<String?>?
    @State private var chatPeer: String?
    @State private var wallet = false
    @State private var needed: MoneyNeeded?
    @State private var shown = false
    var body: some View {
        MarketNavigationContainer {
            EscrowWeb(store: store, owner: store.snapshot.publicKey, listingID: listingID, tradeID: tradeID, checkout: checkout,
                      events: EscrowEvents(orderCreated: created.map { value in { value.wrappedValue = $0 } }, sent: { dismiss() }, contact: { chatPeer = $0 }, wallet: { wallet = true }, addMoney: { needed = $0 }, height: { _ in shown = true }),
                      revision: store.escrowRevision &+ (wallet || needed != nil ? 1 : 0))
                // The page takes a moment to load.
                .overlay { if !shown { ProgressView("Opening…").tint(MarketTheme.muted).foregroundStyle(MarketTheme.muted) } }
                .background(MarketTheme.paper.ignoresSafeArea()).marketPlainBar()
                .navigationTitle("Protected payment").marketInlineTitle()
                .toolbar { ToolbarItem(placement:.cancellationAction) { MarketDoneButton { dismiss() } } }
                .modifier(EscrowDestinations(chatPeer: $chatPeer, wallet: $wallet, needed: $needed))
                .onChange(of:store.snapshot.publicKey) { _ in dismiss() }
                .onAppear { store.escrowPages += 1 }.onDisappear { store.escrowPages -= 1 }
        }
    }
}

/// The private chat and the wallet, which a trade opens on request.
private struct EscrowDestinations: ViewModifier {
    @EnvironmentObject private var store: MarketStore
    @Binding var chatPeer: String?
    @Binding var wallet: Bool
    @Binding var needed: MoneyNeeded?
    func body(content: Content) -> some View {
        content
            .marketPage(isPresented: Binding(get: { chatPeer != nil }, set: { if !$0 { chatPeer = nil } })) {
                if let peer = chatPeer {
                    ConversationView(conversation: store.snapshot.conversations.first { $0.id == peer } ?? MarketConversation(id: peer, name: "Conversation", messages: []),
                        context: nil, threadKey: "general").marketSheetScope()
                }
            }
            .marketPage(isPresented: $wallet) { WalletView().marketSheetScope() }
            .marketPage(item: $needed) { AddMoneyView(needed: $0).marketSheetScope() }
    }
}

/// The protected payment of an order, on the order page itself.
struct OrderEscrowSection: View {
    @EnvironmentObject private var store: MarketStore
    let order: MarketOrder
    /// What to show until the panel has loaded, unless the page around it says that already.
    var waiting: MarketNextStep? = nil
    var openOrder: (String) -> Void = { _ in }
    /// Sending this order again with another provider, and the order that made.
    @State private var again: EscrowCheckout?
    @State private var sentAgain: String?
    /// Heights the panel had before, so opening an order again does not make the page jump.
    private static var heights: [String: CGFloat] = [:]
    @State private var height: CGFloat?
    @State private var chatPeer: String?
    @State private var wallet = false
    @State private var needed: MoneyNeeded?
    var body: some View {
        let known = store.snapshot.escrowCards.contains { $0.matches(order) }
        let buyer = order.buyer == store.snapshot.publicKey
        Group {
            if let trade = order.escrowTradeId, let item = order.items.first, known || buyer && order.status != "cancelled" && order.otherDevice != true {
                EscrowWeb(store: store, owner: store.snapshot.publicKey, listingID: known ? nil : item.id, tradeID: trade,
                          checkout: known ? nil : EscrowCheckout(quantity: item.quantity, note: order.note, delivery: order.deliveryRequest, resumeOrder: order),
                          mode: .inline,
                          events: EscrowEvents(contact: { chatPeer = $0 }, wallet: { wallet = true }, addMoney: { needed = $0 }, chooseProvider: {
                              sentAgain = nil
                              again = EscrowCheckout(quantity: item.quantity, note: order.note, delivery: order.deliveryRequest, fulfillment: order.fulfillment.flatMap(MarketFulfillment.init(rawValue:)), deliverTo: order.deliverTo, choosesProvider: true, without: order.escrowProvider)
                          }, height: { height = $0; Self.heights[order.id] = $0 }),
                          revision: store.escrowRevision &+ (wallet || needed != nil ? 1 : 0))
                    .id("\(trade).\(known)").frame(height: height ?? Self.heights[order.id] ?? 250)
                    .overlay(alignment: .top) {
                        // The panel takes a moment to load. Until then this shows the step the app already knows.
                        if height == nil {
                            HStack(alignment: .top, spacing: 12) {
                                VStack(alignment: .leading, spacing: 10) {
                                    Text(waiting?.title ?? "Protected payment").marketFont(size: 19, weight: .bold)
                                    if let waiting { Text(waiting.detail).marketFont(size: 15).foregroundStyle(MarketTheme.muted) }
                                }
                                Spacer(minLength: 0); ProgressView().controlSize(.small)
                            }.padding(17).overlay { RoundedRectangle(cornerRadius: 16).stroke(MarketTheme.line, lineWidth: 2) }.background(MarketTheme.paper)
                        }
                    }
                    .onAppear { store.escrowPages += 1 }.onDisappear { store.escrowPages -= 1 }
            } else if order.status != "cancelled" && order.otherDevice == true {
                // Only the device that sent this order may finish sending it. Another one would order, and pay, twice.
                VStack(alignment: .leading, spacing: 10) {
                    Text(buyer ? "You ordered this on another device" : "You accepted this on another device").marketFont(size: 19, weight: .bold)
                    Text(buyer ? "Open Iris Market there to pay, release the money or get help. If it was paid, the money is still locked." : "Open Iris Market there to see whether the money is locked, and to collect it.").marketFont(size: 15)
                    Text("Don’t have that device anymore? The \(buyer ? "seller" : "buyer") and the escrow provider can still settle it together.").marketFont(size: 15).foregroundStyle(MarketTheme.muted)
                    if let provider = order.escrowProvider { Button("Message escrow provider") { chatPeer = provider }.buttonStyle(PrimaryButton(dark: false)) }
                }.fixedSize(horizontal: false, vertical: true).padding(17).frame(maxWidth: .infinity, alignment: .leading).overlay { RoundedRectangle(cornerRadius: 16).stroke(MarketTheme.line, lineWidth: 2) }
            } else if order.status != "cancelled" {
                Text("The payment details are on their way from the buyer.").marketFont(size: 13).foregroundStyle(MarketTheme.muted)
            }
        }.modifier(EscrowDestinations(chatPeer: $chatPeer, wallet: $wallet, needed: $needed))
            .marketPage(item: $again, onDismiss: { if let sentAgain { openOrder(sentAgain) } }) { checkout in
                MarketplaceEscrowView(listingID: order.items.first?.id, checkout: checkout, created: $sentAgain).marketSheetScope()
            }
            // The new order takes the place of this one.
            .onChange(of: sentAgain) { id in
                if id != nil, store.snapshot.orders.first(where: { $0.id == order.id })?.actions?.contains(where: { $0.id == "cancel" }) == true { store.updateOrder(order.id, patch: ["status": "cancelled"]) { _ in } }
            }
    }
}

/// Sends a reviewed order with the suggested provider in one step, without another page.
struct EscrowOrderRequest: View {
    @EnvironmentObject private var store: MarketStore
    let listingID: String
    let provider: String
    let tradeID: String
    let checkout: EscrowCheckout
    let onOrder: (String) -> Void
    let onFinish: (String?) -> Void
    var body: some View {
        EscrowWeb(store: store, owner: store.snapshot.publicKey, listingID: listingID, tradeID: nil, checkout: checkout,
                  mode: .request(id: tradeID, provider: provider), events: EscrowEvents(orderCreated: onOrder, finished: onFinish), revision: 0)
            .frame(width: 1, height: 1).opacity(0.01).accessibilityHidden(true)
    }
}

/// Carries protected payments along while no page shows them, so nobody waits for someone to reopen an order.
struct EscrowBackground: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.scenePhase) private var phase
    #if os(macOS)
    @State private var appActive = NSApplication.shared.isActive
    #endif
    private var awake: Bool {
        #if os(macOS)
        phase != .background && appActive
        #else
        phase == .active
        #endif
    }
    var body: some View {
        Group {
            if awake && store.escrowPages == 0 && !store.unattendedTrades.isEmpty {
                EscrowWeb(store: store, owner: store.snapshot.publicKey, listingID: nil, tradeID: nil, checkout: nil, mode: .background, revision: store.escrowRevision)
                    .id(store.snapshot.publicKey).frame(width: 1, height: 1).opacity(0.01).allowsHitTesting(false).accessibilityHidden(true)
            }
        }
        #if os(macOS)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in appActive = true }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in appActive = false }
        #endif
    }
}

extension MarketStore {
    /// Changes whenever a trade or its order does.
    var escrowRevision: UInt64 {
        var hasher = Hasher()
        hasher.combine(snapshot.tradeSteps?.count ?? 0)
        for order in snapshot.orders where order.escrowTradeId != nil { hasher.combine(order.id); hasher.combine(order.status) }
        return UInt64(bitPattern: Int64(hasher.finalize()))
    }
    /// Trades whose automatic steps may still be ahead.
    var unattendedTrades: [String] {
        guard ready, !demo, snapshot.messagingReady else { return [] }
        return snapshot.escrowCards.filter { card in
            guard card.joined else { return false }
            switch card.status {
            // A payment that was cut off before may have gone through.
            case "Declined": return snapshot.orders.contains { $0.id == card.deal.orderId && $0.buyer == snapshot.publicKey && Date().timeIntervalSince1970 - Double($0.updatedAt) < 2 * 86_400 }
            // The money has settled it, and the order still has to say so.
            case "Payment refunded": return snapshot.orders.contains { $0.id == card.deal.orderId && !$0.terminal }
            case "Payment released": return snapshot.orders.contains { $0.id == card.deal.orderId && !$0.terminal && $0.isDecided }
            default: return true
            }
        }.map(\.id)
    }
}

/// Coordinates exclusive access to the Cashu SQLite wallet between cached escrow handles and interactive wallet screens.
actor EscrowWalletRegistry {
    static let shared = EscrowWalletRegistry()
    private var sessions: [UUID: EscrowWalletSession] = [:]
    fileprivate func register(_ id: UUID, _ session: EscrowWalletSession) { sessions[id] = session }
    fileprivate func unregister(_ id: UUID) { sessions.removeValue(forKey: id) }
    func closeAll() async {
        for session in sessions.values { await session.close() }
    }
}

/// Reuses one `MarketWallet` handle across consecutive escrow calls, closing automatically after 20s idle
/// or immediately whenever the page stops or an interactive wallet screen needs exclusive access.
fileprivate actor EscrowWalletSession {
    private let id = UUID()
    private var registered = false
    private var wallet: MarketWallet?
    private var activeKey: String?
    private var idleCloseTask: Task<Void, Never>?
    private let idleTimeoutNanoseconds: UInt64 = 20_000_000_000

    private func openHandle(_ material: WalletCredentials.Material) async throws -> MarketWallet {
        if !registered {
            registered = true
            await EscrowWalletRegistry.shared.register(id, self)
        }
        let key = "\(material.baseDirectory.path)|\(material.owner)|\(material.device)"
        if let wallet, activeKey == key {
            scheduleIdleClose()
            return wallet
        }
        wallet = nil
        activeKey = nil
        let opened = try MarketWallet(
            baseDir: material.baseDirectory.path,
            ownerPublicKey: material.owner,
            devicePublicKey: material.device,
            seed: material.seed
        )
        wallet = opened
        activeKey = key
        scheduleIdleClose()
        return opened
    }

    private func scheduleIdleClose() {
        idleCloseTask?.cancel()
        let timeout = idleTimeoutNanoseconds
        idleCloseTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: timeout)
            guard !Task.isCancelled else { return }
            await self?.close()
        }
    }

    func close() {
        idleCloseTask?.cancel()
        idleCloseTask = nil
        wallet = nil
        activeKey = nil
    }

    func dispose() async {
        close()
        if registered {
            registered = false
            await EscrowWalletRegistry.shared.unregister(id)
        }
    }

    func call(_ request: String, material: WalletCredentials.Material) async throws -> String {
        let handle = try await openHandle(material)
        let response = try handle.escrow(request: request)
        scheduleIdleClose()
        return response
    }

    /// Money this person already has at each payment service.
    func held(material: WalletCredentials.Material) async throws -> [String: UInt64] {
        let handle = try await openHandle(material)
        let json = try handle.snapshot(refresh: false)
        scheduleIdleClose()
        struct Money: Decodable { let balances: [NativeWalletBalance] }
        return try JSONDecoder().decode(Money.self, from: Data(json.utf8)).balances.filter { $0.unit == "sat" }.reduce(into: [:]) { $0[$1.mint, default: 0] += $1.amount }
    }
}
private enum EscrowMode: Equatable { case page, inline, background, request(id: String, provider: String) }
private struct EscrowEvents {
    var orderCreated: ((String) -> Void)?
    /// The order request is on its way, and the order page shows the rest.
    var sent: () -> Void = {}
    var contact: (String) -> Void = { _ in }
    var wallet: () -> Void = {}
    var addMoney: (MoneyNeeded) -> Void = { _ in }
    var chooseProvider: () -> Void = {}
    var height: (CGFloat) -> Void = { _ in }
    var finished: (String?) -> Void = { _ in }
}
#if os(macOS)
/// Scrolling over the payment scrolls the order page around it.
private final class EscrowPageView: WKWebView {
    var embedded = false
    override func scrollWheel(with event: NSEvent) { if embedded { nextResponder?.scrollWheel(with: event) } else { super.scrollWheel(with: event) } }
}
#else
private typealias EscrowPageView = WKWebView
#endif
private struct EscrowWeb {
    let store: MarketStore, owner: String, listingID: String?, tradeID: String?, checkout: EscrowCheckout?
    var mode = EscrowMode.page
    var events = EscrowEvents()
    let revision: UInt64
    @MainActor func makeCoordinator() -> Controller { Controller(store:store,owner:owner,listing:listingID,trade:tradeID,checkout:checkout,mode:mode,events:events) }
    @MainActor final class Controller: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply {
        let store: MarketStore, owner: String, listing: String?
        let checkout: EscrowCheckout?
        let mode: EscrowMode
        var events: EscrowEvents
        var trade: String?
        weak var web: WKWebView?
        var revision: UInt64?
        let wallet = EscrowWalletSession()
        private var restarted = Date.distantPast
        #if !os(macOS)
        private var still: NSKeyValueObservation?
        #endif
        let index = Bundle.main.url(forResource:"index",withExtension:"html",subdirectory:"escrow")
        init(store: MarketStore, owner: String, listing: String?, trade: String?, checkout: EscrowCheckout?, mode: EscrowMode, events: EscrowEvents) {
            self.store = store; self.owner = owner; self.listing = listing; self.trade = trade
            self.checkout = checkout; self.mode = mode; self.events = events
        }
        /// The trade belongs to an order already in Orders, which stays usable when the escrow setting is off.
        private func linked(_ id: String?) -> Bool { id != nil && store.snapshot.orders.contains { $0.escrowTradeId == id } }
        private var permitted: Bool {
            mode == .background || store.snapshot.settings.escrowUi || linked(trade) ||
                (trade != nil && store.snapshot.tradeSteps?.contains { $0.mine && $0.step.tradeId==trade && $0.step.action=="join" } == true)
        }
        /// The one trade this page is about, or any trade the background may carry along.
        private func covers(_ id: String?) -> Bool {
            guard let id else { return false }
            return mode == .background ? store.unattendedTrades.contains(id) : id == trade
        }
        func begin() -> WKWebView {
            let config=WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            // A payment must not stop halfway because another window covers this one.
            if #available(iOS 17.0, macOS 14.0, *) { config.preferences.inactiveSchedulingPolicy = .none }
            config.userContentController.addScriptMessageHandler(self,contentWorld:.page,name:"escrow")
            let view=EscrowPageView(frame:.zero,configuration:config)
            if mode == .inline {
                #if os(macOS)
                view.embedded = true
                view.setValue(false, forKey: "drawsBackground")
                #else
                view.isOpaque = false; view.backgroundColor = .clear; view.scrollView.backgroundColor = .clear; view.scrollView.isScrollEnabled = false
                // The keyboard moves a page inside its own frame, and the field somebody writes in would leave the screen. The page around it scrolls instead.
                still = view.scrollView.observe(\.contentOffset, options: .new) { scroll, _ in
                    MainActor.assumeIsolated { if scroll.contentOffset != .zero { scroll.contentOffset = .zero } }
                }
                #endif
            }
            #if !os(macOS)
            // Pages that only work in the background are nothing to read.
            switch mode { case .background, .request: view.accessibilityElementsHidden = true; default: break }
            #endif
            view.navigationDelegate=self;view.uiDelegate=self;web=view
            if let index { view.loadFileURL(index,allowingReadAccessTo:index.deletingLastPathComponent()) }
            return view
        }
        /// The system may stop a page's process, for example when memory runs low. Without this the payment would stay blank.
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            // An order request may have gone out already, so it is not simply sent again.
            if case .request = mode { events.finished("Could not send this order. Try again."); return }
            let wait: TimeInterval = Date().timeIntervalSince(restarted) < 5 ? 5 : 0
            restarted = Date()
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
                guard let self, let web = self.web, let index = self.index else { return }
                web.loadFileURL(index, allowingReadAccessTo: index.deletingLastPathComponent())
            }
        }
        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy)->Void) {
            decisionHandler(navigationAction.targetFrame?.isMainFrame==true && navigationAction.request.url?.standardizedFileURL==index?.standardizedFileURL ? .allow : .cancel)
        }
        #if os(macOS)
        /// An iPhone lets people choose photos by itself.
        func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
            let panel = NSOpenPanel()
            panel.allowedContentTypes = [.image]; panel.allowsMultipleSelection = parameters.allowsMultipleSelection; panel.canChooseDirectories = false
            guard let window = webView.window else { completionHandler(nil); return }
            panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
        }
        #endif
        func update(_ next:UInt64, _ events: EscrowEvents) { self.events=events; if revision != next { revision=next; web?.evaluateJavaScript("window.escrowRefresh?.()") } }
        func stop() {
            #if !os(macOS)
            still?.invalidate()
            still = nil
            #endif
            if let web {
                web.evaluateJavaScript("window.escrowClose?.()", completionHandler: nil)
                web.stopLoading()
                web.configuration.userContentController.removeScriptMessageHandler(forName: "escrow", contentWorld: .page)
                web.navigationDelegate = nil
                web.uiDelegate = nil
                web.loadHTMLString("", baseURL: nil)
            }
            web = nil
            let session = wallet
            Task { await session.dispose() }
        }
        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?,String?)->Void) {
            guard web != nil, message.frameInfo.isMainFrame, message.frameInfo.request.url?.standardizedFileURL==index?.standardizedFileURL,
                  store.snapshot.publicKey==owner, permitted, !store.demo,
                  let raw=message.body as? String, raw.utf8.count<(raw.hasPrefix(#"{"method":"sendPhoto""#) ? 45_000_000 : 350_000),
                  let obj=try? JSONSerialization.jsonObject(with:Data(raw.utf8)) as? [String:Any],let method=obj["method"] as? String else { replyHandler(nil,"Close this trade and reopen it.");return }
            let args=obj["args"] as? [String:Any] ?? [:]
            Task { @MainActor in
                do { let result=try await self.call(method,args);guard self.web != nil,self.store.snapshot.publicKey==self.owner else {throw CancellationError()}
                    replyHandler(try self.encode(["result":result]),nil)
                } catch { replyHandler(nil,marketErrorMessage(error)) }
            }
        }
        /// Scrolls the order page around this one until the given part is on the screen.
        private func show(_ part: CGRect) {
            guard let web else { return }
            #if os(macOS)
            web.scrollToVisible(part)
            #else
            var parent = web.superview
            while let view = parent, !(view is UIScrollView) { parent = view.superview }
            if let page = parent as? UIScrollView { page.scrollRectToVisible(web.convert(part, to: page), animated: !UIAccessibility.isReduceMotionEnabled) }
            #endif
        }
        private func encode(_ value: Any) throws -> String { String(decoding:try JSONSerialization.data(withJSONObject:value),as:UTF8.self) }
        private func parse(_ raw: String) throws -> Any { try JSONSerialization.jsonObject(with:Data(raw.utf8)) }
        private func call(_ method:String,_ args:[String:Any]) async throws -> Any {
            let id=args["trade_id"] as? String
            switch method {
            case "selection":
                var selection: [String: Any] = [:]
                selection["listing_id"] = listing
                selection["trade_id"] = trade
                selection["order"] = checkout?.selection
                switch mode {
                case .page: break
                case .inline: selection["inline"] = true
                case .background: selection["background"] = true
                case .request(let id, let provider): selection["request"] = ["id": id, "provider": provider]
                }
                return selection
            case "size":
                if mode == .inline || mode == .page, let height = args["height"] as? Double, (1...20_000).contains(height) { events.height(height) }
                return true
            case "show":
                guard mode == .inline, let top = args["top"] as? Double, let bottom = args["bottom"] as? Double, top >= 0, bottom > top, bottom < 20_000 else { return true }
                // The page has just grown around it.
                try? await Task.sleep(nanoseconds: 150_000_000)
                show(CGRect(x: 0, y: top - 16, width: 1, height: bottom - top + 32))
                return true
            case "requested":
                guard case .request = mode else { throw CancellationError() }
                events.finished(args["error"] as? String)
                return true
            case "trades": return ["owner": owner, "ids": mode == .background ? store.unattendedTrades : []] as [String: Any]
            case "sent": events.sent(); return true
            case "chooseProvider": events.chooseProvider(); return true
            case "openWallet":
                await wallet.close()
                if let mint = args["mint"] as? String, let sats = args["sats"] as? NSNumber, sats.int64Value > 0 { events.addMoney(MoneyNeeded(mint: mint, sats: sats.uint64Value)) }
                else { events.wallet() }
                return true
            case "received", "returned":
                guard let order = store.snapshot.orders.first(where: { $0.id == args["id"] as? String }), [order.buyer, order.seller].contains(owner), covers(order.escrowTradeId) else { return true }
                if method == "received" ? ["accepted", "in-transit"].contains(order.status) : !order.terminal {
                    _ = await withCheckedContinuation { c in store.updateOrder(order.id, patch: ["status": method == "received" ? "delivered" : "cancelled"]) { c.resume(returning: $0) } }
                }
                return true
            case "createOrder":
                guard let checkout, let listing, let id, let provider = args["provider"] as? String,
                      store.snapshot.settings.escrowUi, (trade == nil || trade == id), args["listing_id"] as? String == listing,
                      args["quantity"] as? Int == checkout.quantity, args["note"] as? String == checkout.note else { throw CancellationError() }
                let fulfillment = checkout.resumeOrder?.fulfillment ?? checkout.fulfillment?.rawValue
                let delivery = try checkout.delivery.map { try $0.projection() as NSDictionary }
                func matchingOrder() -> MarketOrder? {
                    store.snapshot.orders.first { order in
                        guard order.escrowTradeId == id, order.escrowProvider == provider, order.buyer == owner,
                              order.items.count == 1, order.items.first?.id == listing, order.items.first?.quantity == checkout.quantity,
                              order.note == checkout.note, order.fulfillment == fulfillment else { return false }
                        return (try? order.deliveryRequest.map { try $0.projection() as NSDictionary }) == delivery
                    }
                }
                if let existing = matchingOrder(), !checkout.consumeBasket {
                    if checkout.resumeOrder == nil { events.orderCreated?(existing.id) }
                    return existing.id
                }
                guard checkout.resumeOrder == nil else { throw MarketRouteError.message("The order changed. Reopen it to continue.") }
                var request: [String: Any] = ["type":"request_order", "listing_id":listing, "escrow_trade_id":id,
                    "escrow_provider":provider, "quantity":checkout.quantity, "note":checkout.note]
                request["fulfillment"] = fulfillment
                request["delivery_request"] = delivery
                request["deliver_to"] = try? checkout.deliverTo?.projection()
                if checkout.consumeBasket { request["consume_basket"] = true }
                let ok = await withCheckedContinuation { c in store.command(request) { c.resume(returning: $0) } }
                guard ok, let order = matchingOrder() else { throw MarketRouteError.message(store.alert ?? "Could not save this order.") }
                events.orderCreated?(order.id)
                return order.id
            case "acceptOrder":
                guard let trade, trade == id, let order = store.snapshot.orders.first(where: { $0.id == args["id"] as? String && $0.seller == owner }),
                      order.escrowProvider == args["provider"] as? String,
                      let card = store.snapshot.escrowCards.first(where: { $0.id == trade && $0.matches(order) }),
                      card.status != "Declined", ["requested", "accepted", "in-transit"].contains(order.status)
                else { throw MarketRouteError.message("Review the current order and its provider before accepting.") }
                if order.status == "requested" {
                    let ok = await withCheckedContinuation { c in store.updateOrder(order.id, patch: ["status":"accepted"]) { c.resume(returning: $0) } }
                    guard ok else { throw MarketRouteError.message(store.alert ?? "Could not accept this order.") }
                }
                return true
            case "order":
                guard let order = store.snapshot.orders.first(where: { $0.id == args["id"] as? String }),
                      [order.buyer, order.seller].contains(owner), let item = order.items.first,
                      let provider = order.escrowProvider, let trade = order.escrowTradeId else {
                    throw MarketRouteError.message("The linked order has not reached this device yet.")
                }
                return ["id":order.id, "buyer":order.buyer, "seller":order.seller, "listing_id":item.id, "title":item.title, "currency":item.currency,
                    "provider":provider, "trade_id":trade, "status":order.status, "trip":order.deliveryRequest != nil, "elsewhere":order.otherDevice == true, "cancelled_by":order.cancelledBy ?? "", "declined":order.declined == true, "quantity":item.quantity, "fulfillment":order.fulfillment ?? ""] as [String: Any]
            case "sendPhoto":
                guard covers(id), mode != .background, let text = args["data"] as? String, let number = args["number"] as? Int else { throw CancellationError() }
                let photo = try await Task.detached(priority: .userInitiated) {
                    guard let data = Data(base64Encoded: text) else { throw CancellationError() }
                    return try PreparedListingFile.image(data, name: "Photo")
                }.value
                return try await store.sendPrivatePhoto(photo, number: min(max(number, 1), 20), expectedOwner: owner)
            case "openPhoto":
                guard covers(id), mode != .background, let nhash = args["nhash"] as? String else { throw CancellationError() }
                let data = try await store.openPrivateFile(nhash)
                return try await Task.detached(priority: .userInitiated) {
                    guard let type = PreparedListingFile.photoType(data) else { throw MarketRouteError.message("Not a photo") }
                    return "data:\(type);base64," + data.base64EncodedString()
                }.value
            case "contact":
                guard let peer = args["peer"] as? String, peer != owner, let trade, trade == id,
                      store.snapshot.escrowCards.contains(where: { $0.id == trade && [$0.deal.buyer, $0.deal.seller, $0.deal.provider].contains(peer) })
                else { throw MarketRouteError.message("Choose another participant in this trade.") }
                let ok = await withCheckedContinuation { c in store.command(["type":"contact","author":peer]) { c.resume(returning: $0) } }
                guard ok else { throw MarketRouteError.message(store.alert ?? "Could not open this conversation.") }
                // What was written for everyone goes along, so it isn’t sent there by mistake.
                if let text = args["text"] as? String, !text.isEmpty { store.messageDrafts.add(text, for: .init(account: owner, peer: peer, context: "general")) }
                events.contact(peer)
                return true
            case "context":
                if trade == nil { await PaymentMints.shared.check() }
                let held: [String: UInt64]
                if trade == nil, let material = try? await store.loadWalletCredentials() {
                    held = (try? await wallet.held(material: material)) ?? [:]
                } else {
                    held = [:]
                }
                // Dates and numbers look like in the app around the page, which ignores a region that is set apart from the language.
                let locale = Locale.current, pageLocale = [locale.language.languageCode?.identifier, locale.region?.identifier].compactMap { $0 }.joined(separator: "-")
                var names = store.snapshot.people.mapValues(\.displayName)
                // Someone whose profile is not here yet keeps the name the rest of the app gives them.
                let seller = listing.flatMap { id in store.snapshot.listings.first { $0.id == id }?.author }
                let others = store.snapshot.escrowCards.filter { covers($0.id) }.flatMap { [$0.deal.buyer, $0.deal.seller, $0.deal.provider] } + [seller]
                for case let key? in others where names[key]?.isEmpty ?? true { names[key] = MarketPerson.unnamed(key).name }
                var contacts: [String: [String: Any]] = [:]
                for (key, name) in names where !name.isEmpty { contacts[key] = ["id": key, "name": name] }
                for chat in store.snapshot.conversations {
                    contacts[chat.id] = ["id": chat.id, "name": names[chat.id] ?? chat.name, "contact": true]
                }
                let suggested = store.snapshot.escrowDefault.map { ["profile": $0.profile, "name": $0.name, "notice": $0.notice] }
                return ["enabled":true, "defaultProvider":suggested.map { $0 as Any } ?? NSNull(), "canProvide":store.snapshot.canSign, "allowFunding":store.snapshot.settings.escrowUi || linked(trade), "names":names, "owner":owner, "locale":pageLocale,
                    "contacts":Array(contacts.values), "mints":PaymentMints.shared.all, "closed":PaymentMints.shared.closed, "held":held] as [String:Any]
            case "discoverProviders":
                guard trade == nil, store.snapshot.settings.escrowUi, let listing, listing == args["listing_id"] as? String else { throw CancellationError() }
                let ok = await withCheckedContinuation { c in store.command(["type":"discover_escrow_providers"]) { c.resume(returning: $0) } }
                guard ok else { throw MarketRouteError.message(store.alert ?? "Could not check public escrow services.") }
                let result = try parse(await store.escrowRead("listing", value: listing, owner: owner)) as? [String: Any]
                return result?["escrow_candidates"] as? [[String: Any]] ?? []
            case "profileKey":return try escrowProfileKey(value:args["value"] as? String ?? "")
            case "words", "keepWords":
                let peer = "trade:" + (args["trade_id"] as? String ?? "")
                let wrong = NativeMessageDrafts.Key(account: owner, peer: peer, context: "wrong"), comment = NativeMessageDrafts.Key(account: owner, peer: peer, context: "comment")
                if method == "words" { return ["wrong": store.tradeWords[wrong], "comment": store.tradeWords[comment]] }
                store.tradeWords[wrong] = args["wrong"] as? String ?? ""; store.tradeWords[comment] = args["comment"] as? String ?? ""
                return true
            case "records":
                guard covers(id) else {throw CancellationError()}
                let raw=try await store.escrowRead("records",value:"",owner:owner)
                let rows=try parse(raw) as? [[String:Any]] ?? []
                return rows.filter {($0["step"] as? [String:Any])?["trade_id"] as? String == id}
            case "listing": return try parse(await store.escrowRead("listing",value:args["id"] as? String ?? "",owner:owner,refresh:args["latest"] as? Bool == true))
            case "price": return try parse(await store.escrowRead("price", value: args["key"] as? String ?? "", owner: owner))
            case "certificate":
                guard let id, covers(id), let key = args["key"] as? String else { throw CancellationError() }
                return try parse(await store.escrowRead("certificate", value: key, owner: owner, tradeId: id))
            case "send":
                guard let step=args["step"] as? [String:Any],let next=step["trade_id"] as? String,let peers=args["peers"] as? [String],let operation=args["operation_id"] as? String else {throw CancellationError()}
                if mode == .background { guard covers(next) else { throw CancellationError() } }
                else if trade == nil {guard step["action"] as? String=="invite",let deal=step["deal"] as? [String:Any],deal["listing_id"] as? String==listing,deal["taker"] as? String==owner else {throw CancellationError()}}
                else if trade != next {throw CancellationError()}
                let ok=await withCheckedContinuation { c in store.command(["type":"send_trade_step","step":step,"peers":peers,"operation_id":operation]) {c.resume(returning:$0)} }
                guard ok else {throw NSError(domain:"IrisEscrow",code:1,userInfo:[NSLocalizedDescriptionKey:store.alert ?? "Sending failed. Reopen the trade and retry."])}
                if mode != .background { trade=next };return true
            case "wallet":
                guard covers(id) else {throw CancellationError()}
                let op = args["op"] as? String
                if op == "fund" && !(store.snapshot.settings.escrowUi || linked(id)) { throw MarketRouteError.message("Enable escrow in Settings before funding this order.") }
                if ["fund", "prepare", "cosign", "complete"].contains(op ?? "") && !store.snapshot.messagingReady {
                    throw MarketRouteError.message("Approve this device for private messages before moving funds.")
                }
                return try parse(await wallet.call(encode(args),material:try await store.loadWalletCredentials()))
            case "rate":
                guard let trade,id==trade,let profile=args["profile"] as? String,let rating=args["rating"] as? Int,(1...5).contains(rating) else {throw CancellationError()}
                _=try await store.publishReview(target:profile,rating:UInt8(rating),body:"",expectedOwner:owner);return true
            default: throw CancellationError()
            }
        }
    }
}
#if os(macOS)
extension EscrowWeb: NSViewRepresentable {
    func makeNSView(context:Context)->WKWebView { context.coordinator.begin() }
    func updateNSView(_ nsView:WKWebView,context:Context) {context.coordinator.update(revision, events)}
    static func dismantleNSView(_ nsView:WKWebView,coordinator:Controller){coordinator.stop()}
}
#else
extension EscrowWeb: UIViewRepresentable {
    func makeUIView(context:Context)->WKWebView {context.coordinator.begin()}
    func updateUIView(_ uiView:WKWebView,context:Context) {context.coordinator.update(revision, events)}
    static func dismantleUIView(_ uiView:WKWebView,coordinator:Controller){coordinator.stop()}
}
#endif
