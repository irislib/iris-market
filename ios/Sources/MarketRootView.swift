import SwiftUI

struct MarketRootView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("market.appearance") private var appearance = MarketAppearance.system.rawValue
    #if os(macOS)
    @StateObject private var desktopNavigation = MarketDesktopNavigation()
    @State private var desktopDidAppear = false
    @State private var desktopIsActive = NSApplication.shared.isActive
    #endif
    @State private var tab = MarketTab.browse
    @State private var compose = false
    @State private var composeAfterName = false
    /// Set when a listing was just posted, until its page opens.
    @State private var published: MarketListing?
    @State private var toOrders = false
    @State private var liveID: String?
    @State private var transport = false
    @State private var wallet = false
    @State private var aiSettings = false
    @State private var selected: MarketListing?
    @State private var photoFilter: Bool?
    @State private var browseQuery = ""
    @State private var browseSide = "offer"
    enum MarketTab: String, CaseIterable {
        case browse = "Home", saved = "Saved", orders = "Orders", inbox = "Inbox", profile = "Profile", settings = "Settings", wallet = "Wallet", transport = "Transport"
        var symbol: String { switch self { case .browse: return "square.grid.2x2.fill"; case .saved: return "heart.fill"; case .orders: return "shippingbox.fill"; case .inbox: return "bubble.left.and.bubble.right.fill"; case .profile: return "person.crop.circle.fill"; case .settings: return "gearshape.fill"; case .wallet: return "wallet.pass.fill"; case .transport: return "arrow.triangle.swap" } }
    }
    private var hasProfile: Bool { store.ready && !store.demo && store.snapshot.profileNameRequired != true && !store.snapshot.publicKey.isEmpty }
    private var ownPerson: MarketPerson {
        store.snapshot.people[store.snapshot.publicKey] ?? MarketPerson(author: store.snapshot.publicKey, name: NativeProfileNames.name(seed: store.snapshot.publicKey), pictureUrl: nil, connection: MarketPerson.unnamed(store.snapshot.publicKey).connection)
    }
    private var needsName: Bool { store.snapshot.profileNameRequired == true && !store.demo }
    /// A new person gives a name first; the form then opens by itself.
    private func startListing() {
        if needsName { composeAfterName = true; store.requestProfileSetup() } else { compose = true }
    }
    private func waiting(_ item: MarketTab) -> Int { item == .orders ? store.waitingForMe : item == .inbox ? store.unreadThreads : 0 }
    private func showPublished() {
        guard let listing = published else { return }
        published = nil; liveID = listing.id; selected = listing
    }
    private func continueListing() {
        let wanted = composeAfterName; composeAfterName = false
        if wanted && !needsName { compose = true }
    }
    var body: some View {
        #if os(macOS)
        desktopBody.safeAreaInset(edge: .top) { VStack(spacing: 0) { MarketOfflineNote(); MarketSignerApprovalLink() } }.background { EscrowBackground() }
        #else
        mobileBody.safeAreaInset(edge: .top) { VStack(spacing: 0) { MarketOfflineNote(); MarketSignerApprovalLink() } }.background { EscrowBackground() }
        #endif
    }
    private var mobileBody: some View {
        VStack(spacing: 0) {
            HStack(spacing: 9) {
                IrisMark().frame(width: 34, height: 34)
                Text("iris market").marketFont(size: 23, weight: .semibold).tracking(-0.8).lineLimit(1).minimumScaleFactor(0.5).foregroundStyle(MarketTheme.ink)
                if NativeTestStorage.enabled { Text("LOCAL TEST").font(.system(size: 9, weight: .bold)).fixedSize().padding(5).background(MarketTheme.peach, in: Capsule()) }
                if store.demo { Text("PREVIEW").marketFont(size: 9, weight: .bold).tracking(1).padding(.horizontal, 7).padding(.vertical, 5).background(MarketTheme.peach.opacity(0.65), in: Capsule()).accessibilityIdentifier("previewBadge") }
                Spacer(minLength: 2)
                Button { startListing() } label: { Image(systemName: "plus").marketFont(size: 20, weight: .medium).frame(width: 41, height: 41).background(MarketTheme.action, in: Circle()).foregroundStyle(MarketTheme.onAction) }
                    .accessibilityLabel("Create a listing").accessibilityIdentifier("createListing")
                Menu {
                    if hasProfile {
                        Button { tab = .profile } label: { Label("\(ownPerson.displayName) · View profile", systemImage: "person.crop.circle.fill") }
                    } else if !store.demo {
                        Button { store.requestProfileSetup() } label: { Label("Sign in", systemImage: "person.crop.circle.fill") }.disabled(!store.ready)
                    }
                    Divider()
                    Button { wallet = true } label: { Label("Wallet", systemImage: "wallet.pass.fill") }.accessibilityIdentifier("openWallet")
                    Button { transport = true } label: { Label("Transport", systemImage: "car.fill") }.accessibilityIdentifier("openTransport")
                    Button { tab = .settings } label: { Label("Settings", systemImage: "gearshape.fill") }
                    Button { aiSettings = true } label: { Label("AI settings", systemImage: "sparkles") }
                    Divider()
                    DisplayCurrencyPicker(store: store).pickerStyle(.menu)
                    Picker("Appearance", selection: $appearance) {
                        Label("Light", systemImage: "sun.max.fill").tag(MarketAppearance.light.rawValue)
                        Label("Dark", systemImage: "moon.fill").tag(MarketAppearance.dark.rawValue)
                        Label("System", systemImage: "circle.lefthalf.filled").tag(MarketAppearance.system.rawValue)
                    }
                } label: {
                    if hasProfile { UserAvatar(person: ownPerson, size: 34).frame(width: 41, height: 41).accessibilityHidden(true) }
                    else { Image(systemName: "ellipsis").marketFont(size: 20, weight: .semibold).frame(width: 41, height: 41).foregroundStyle(MarketTheme.muted) }
                }.menuIndicator(.hidden).accessibilityElement(children: .ignore).accessibilityLabel(Text("Menu")).accessibilityAddTraits(.isButton).accessibilityIdentifier("mainMenu")
            }.padding(.horizontal, 23).padding(.top, 10).padding(.bottom, 16)
            Group {
                switch tab {
                case .browse: BrowseView(selected: $selected, query: searchText, side: $browseSide, photoFilter: $photoFilter)
                case .saved: SavedView(selected: $selected)
                case .orders: OrdersView()
                case .inbox: InboxView()
                case .profile: AuthorProfileView(author: store.snapshot.publicKey, onClose: { tab = .browse })
                case .settings: ProfileView()
                case .wallet: WalletView()
                case .transport: CourierWorkspaceView()
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
            VStack(spacing: 0) {
                Rectangle().fill(MarketTheme.line.opacity(0.8)).frame(height: 1)
                HStack(spacing: 0) {
                    ForEach([MarketTab.browse, .saved, .orders, .inbox], id: \.self) { item in
                        Button {
                            if tab != item {
                                store.consumePushRoute()
                                tab = item
                                if item == .saved { store.filter(query: "", side: "all") }
                                else if item == .browse { resetBrowse() }
                            }
                        } label: {
                            VStack(spacing: 5) {
                                Image(systemName: item.symbol).marketFont(size: 19, weight: .medium).frame(height: 24)
                                    .overlay(alignment: .topTrailing) { if waiting(item) > 0 { MarketCountBadge(count: waiting(item), meaning: item == .inbox ? "new in your inbox" : "waiting for you").offset(x: 13, y: -5) } }
                                Text(item.rawValue).marketFont(size: 10, weight: tab == item ? .semibold : .medium)
                            }.foregroundStyle(tab == item ? MarketTheme.ink : MarketTheme.muted.opacity(0.85))
                                .frame(maxWidth: .infinity).padding(.top, 13).padding(.bottom, 8)
                                .background(alignment: .top) { if tab == item { Capsule().fill(MarketTheme.green).frame(width: 24, height: 3) } }
                        }.accessibilityIdentifier(item == .browse ? "tabExplore" : "tab\(item.rawValue)")
                    }
                }
            }.background(MarketTheme.paper)
        }.background(MarketTheme.paper)
            .sheet(isPresented: Binding(get: { store.profileSetupRequested && store.activeSheetCount == 0 }, set: { if !$0 { store.dismissProfileSetup() } }), onDismiss: continueListing) { ProfileNameEntryView().environmentObject(store) }
            .sheet(isPresented: $aiSettings) { AISettingsView(settings: store.snapshot.settings).marketSheetScope() }
            .sheet(isPresented: $wallet) { WalletView().marketSheetScope() }
            .sheet(isPresented: $transport) { CourierWorkspaceView().marketSheetScope() }
            .sheet(isPresented: $compose, onDismiss: showPublished) { NewListingView(published: $published).marketListingEditorSheetScope() }
            .sheet(item: $selected, onDismiss: backToOrder) { listing in ListingDetailView(listing: listing, justPublished: listing.id == liveID, toOrders: $toOrders).marketSheetScope() }
            .onAppear { openPushRoute() }
            .onChange(of: store.pushRoute) { _ in openPushRoute() }
            .onChange(of: store.lookFor) { _ in openSearch() }
            .onChange(of: toOrders) { value in leaveListing(value) }
            .onChange(of: scenePhase) { _ in openPushRoute() }
            .onChange(of: store.snapshot.revision) { _ in openPushRoute() }
            .onChange(of: store.activeSheetCount) { _ in openPushRoute(); openNext() }
            .onChange(of: store.openNext) { _ in openNext() }
            .alert("Unable to complete action", isPresented: Binding(get: { store.alert != nil && store.activeSheetCount == 0 && !store.signingIn }, set: { if !$0 { store.alert = nil } })) { Button("OK", role: .cancel) { store.alert = nil } } message: { Text(store.alert ?? "") }
    }
    /// Someone ordered or opened the basket from a listing.
    private func leaveListing(_ value: Bool) {
        guard value else { return }
        toOrders = false
        #if os(macOS)
        desktopNavigation.reset()
        #endif
        tab = .orders
    }
    #if os(macOS)
    private var desktopBody: some View {
        NavigationSplitView {
            VStack(alignment: .leading, spacing: 22) {
                HStack(spacing: 9) {
                    IrisMark().frame(width: 28, height: 28)
                    Text("iris market").marketFont(size: 21, weight: .semibold).tracking(-0.7)
                }.padding(.top, 16)
                Button {
                    desktopNavigation.reset()
                    startListing()
                } label: {
                    Label("Post a listing", systemImage: "plus").frame(maxWidth: .infinity).padding(.vertical, 12)
                        .background(MarketTheme.action, in: RoundedRectangle(cornerRadius: 12)).foregroundStyle(MarketTheme.onAction)
                }.accessibilityIdentifier("createListing")
                VStack(spacing: 5) {
                    ForEach([MarketTab.browse, .saved, .orders, .inbox, .wallet, .transport], id: \.self) { item in desktopTab(item) }
                }
                Spacer()
                VStack(spacing: 5) {
                    if hasProfile { desktopTab(.profile) }
                    else if !store.demo {
                        Button { store.requestProfileSetup() } label: {
                            Label("Sign in", systemImage: "person.crop.circle.fill")
                                .marketFont(size: 14, weight: .regular)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 12).padding(.vertical, 11)
                                .foregroundStyle(MarketTheme.muted)
                                .contentShape(Rectangle())
                        }.accessibilityIdentifier("desktopSignIn")
                    }
                    desktopTab(.settings)
                }
                if store.demo { Text("Preview").font(.caption).foregroundStyle(MarketTheme.muted) }
            }.buttonStyle(.plain).padding(16).background(MarketTheme.surface).navigationSplitViewColumnWidth(min: 200, ideal: 220, max: 260)
        } detail: {
            NavigationStack {
                Group {
                    if let listing = selected {
                        ListingDetailView(listing: listing, justPublished: listing.id == liveID, toOrders: $toOrders, desktopSearch: desktopSearchBar, onDesktopBack: { selected = nil; backToOrder() })
                    } else {
                        switch tab {
                        case .browse: BrowseView(selected: $selected, query: searchText, side: $browseSide, photoFilter: $photoFilter, desktopSearch: desktopSearchBar)
                        case .saved: SavedView(selected: $selected)
                        case .orders: OrdersView()
                        case .inbox: InboxView()
                        case .profile: AuthorProfileView(author: store.snapshot.publicKey)
                        case .settings: ProfileView()
                        case .wallet: WalletView()
                        case .transport: CourierWorkspaceView()
                        }
                    }
                }.buttonStyle(.plain).frame(maxWidth: .infinity, maxHeight: .infinity).background(MarketTheme.paper)
                    .navigationTitle(selected != nil ? "Listing" : (tab == .browse && !store.snapshot.query.isEmpty ? "Search results" : tab.rawValue))
                    .marketPage(isPresented: $compose, onDismiss: showPublished) { NewListingView(published: $published).marketListingEditorSheetScope() }
                    .marketPage(isPresented: $aiSettings) { AISettingsView(settings: store.snapshot.settings).marketSheetScope() }
            }.id(tab)
        }.id(desktopNavigation.generation).navigationSplitViewStyle(.balanced).environmentObject(desktopNavigation)
            .sheet(isPresented: Binding(get: { store.profileSetupRequested }, set: { if !$0 { store.dismissProfileSetup() } }), onDismiss: continueListing) { ProfileNameEntryView().environmentObject(store).marketSheetFrame() }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in desktopIsActive = true }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in desktopIsActive = false }
            .alert("Unable to complete action", isPresented: Binding(get: { desktopIsActive && store.alert != nil && !store.signingIn }, set: { if !$0 && desktopIsActive { store.alert = nil } })) { Button("OK", role: .cancel) { store.alert = nil } } message: { Text(store.alert ?? "") }
            .onChange(of: tab) { _ in selected = nil; compose = false }
            .onAppear {
                guard !desktopDidAppear else { return }
                desktopDidAppear = true
                openPushRoute()
            }
            .onChange(of: store.pushRoute) { _ in openPushRoute() }
            .onChange(of: store.lookFor) { _ in openSearch() }
            .onChange(of: store.openNext) { _ in openNext() }
            .onChange(of: toOrders) { value in leaveListing(value) }
    }
    private var desktopSearchBar: DesktopMarketSearchBar {
        DesktopMarketSearchBar(query: searchText, submit: submitDesktopSearch)
    }
    private func submitDesktopSearch() {
        let reviewing = store.localAIProgress != nil
        switch NativeAIReadiness.searchAction(intentOn: store.snapshot.settings.ai.enabled && store.snapshot.showAllResults != true, ready: store.aiSearchEnabled, busy: store.busy && !reviewing, inference: false, query: browseQuery) {
        case .wait: return
        case .settings: desktopNavigation.reset(); aiSettings = true
        case .ai, .text:
            let useAI = store.snapshot.settings.ai.enabled && store.snapshot.showAllResults != true && !browseQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            store.filter(query: browseQuery, side: browseSide, aiSearch: useAI) { success in
                guard success else { return }
                selected = nil
                tab = .browse
                if useAI { store.runAI(type: "curate") }
            }
        }
    }
    private func desktopTab(_ item: MarketTab) -> some View {
        Button {
            guard tab != item || selected != nil || desktopNavigation.hasDestinations else { return }
            desktopNavigation.reset()
            store.consumePushRoute()
            if tab == item {
                selected = nil
                return
            }
            tab = item
            if item == .saved { store.filter(query: "", side: "all") }
            else if item == .browse { resetBrowse() }
        } label: {
            HStack { Label(item.rawValue, systemImage: item.symbol); Spacer(); if waiting(item) > 0 { MarketCountBadge(count: waiting(item), meaning: item == .inbox ? "new in your inbox" : "waiting for you") } }.marketFont(size: 14, weight: tab == item ? .semibold : .regular)
                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12).padding(.vertical, 11)
                .foregroundStyle(tab == item ? MarketTheme.ink : MarketTheme.muted)
                .background(tab == item ? MarketTheme.mint : .clear, in: RoundedRectangle(cornerRadius: 10))
                .contentShape(Rectangle())
        }.accessibilityIdentifier(item == .browse ? "tabExplore" : "tab\(item.rawValue)").accessibilityAddTraits(tab == item ? .isSelected : [])
    }
    #endif
    /// Both keyboards and clear buttons edit this binding. Only clearing a search submits while typing.
    private var searchText: Binding<String> {
        Binding(get: { browseQuery }, set: { value in
            guard value != browseQuery else { return }
            browseQuery = value
            guard value.isEmpty else { return }
            store.filter(query: "", side: browseSide)
            #if os(macOS)
            selected = nil
            tab = .browse
            #endif
        })
    }
    private func resetBrowse() {
        browseQuery = ""
        browseSide = "offer"
        store.filter(query: "", side: "offer")
    }
    /// Closes what is open and searches for something, for example another driver.
    private func openSearch() {
        guard let words = store.lookFor else { return }
        store.lookFor = nil
        #if os(macOS)
        desktopNavigation.reset()
        #endif
        compose = false; transport = false; wallet = false; aiSettings = false; selected = nil
        tab = .browse; browseQuery = words; browseSide = "offer"
        store.filter(query: words, side: "offer")
    }
    /// Opens a listing that a page asked for before it closed.
    private func openNext() {
        #if !os(macOS)
        guard store.activeSheetCount == 0 else { return }
        #endif
        guard let listing = store.openNext else { return }
        store.openNext = nil
        #if os(macOS)
        desktopNavigation.reset()
        #endif
        compose = false; transport = false; wallet = false; aiSettings = false
        tab = .browse; selected = listing
    }
    /// Whoever opened a listing with “Book again” and booked nothing is back at that order.
    private func backToOrder() {
        guard selected == nil, let id = store.leaveBooking() else { return }
        tab = .orders; store.activeOrderID = id
    }
    private func openPushRoute() {
        guard scenePhase == .active, store.ready, !store.demo, store.snapshot.profileNameRequired != true, let route = store.pushRoute else { return }
        #if os(macOS)
        desktopNavigation.reset()
        #endif
        compose = false; transport = false; wallet = false; aiSettings = false; selected = nil
        if let id = route.orderID {
            tab = .orders
            guard store.activeSheetCount == 0, store.snapshot.orders.contains(where: { $0.id == id }) else { return }
            store.activeOrderID = id; store.consumePushRoute()
        } else { tab = .inbox }
    }
}

#if os(macOS)
struct DesktopMarketSearchBar: View {
    @Binding var query: String
    let submit: () -> Void
    var body: some View {
        HStack(spacing: 12) {
            HStack(spacing: 12) {
                Image(systemName: "magnifyingglass").marketFont(size: 18).foregroundStyle(MarketTheme.muted)
                TextField("Search listings", text: $query).textFieldStyle(.plain).marketFont(size: 16)
                    .accessibilityIdentifier("marketSearch").onSubmit(submit)
                if !query.isEmpty {
                    Button { query = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(MarketTheme.muted).frame(width: 36, height: 44)
                    }.buttonStyle(.plain).accessibilityLabel("Clear search")
                }
            }.padding(.horizontal, 16).frame(height: 52)
                .background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 14))
                .overlay(RoundedRectangle(cornerRadius: 14).stroke(MarketTheme.line, lineWidth: 1))
            Button(action: submit) {
                Text("Search").marketFont(size: 15, weight: .semibold)
                    .padding(.horizontal, 22).frame(height: 52)
                    .background(MarketTheme.action, in: RoundedRectangle(cornerRadius: 14))
                    .foregroundStyle(MarketTheme.onAction).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityIdentifier("submitSearch")
        }
    }
}
#endif

private final class BrowseListingCache {
    struct Key: Equatable {
        let revision: UInt64
        let publicKey: String
        let orderKey: String
        let requireMatch: Bool
        let browsing: Bool
        let photoFilter: Bool?
        let showMap: Bool
        let loadingPhotos: Bool
        let query: String
        let side: String
    }
    struct Result {
        let matchCount: Int
        let unavailableCount: Int
        let hasUnreviewed: Bool
        let hasMatching: Bool
        let wantsPhotos: Bool
        let visibleListings: [MarketListing]
        let orderedListings: [MarketListing]
        let mappedCount: Int
    }
    private var lastKey: Key?
    private var lastResult: Result?

    func resolve(
        snapshot: MarketSnapshot,
        order: FeedOrder,
        orderKey: String,
        requireMatch: Bool,
        browsing: Bool,
        photoFilter: Bool?,
        showMap: Bool,
        loadingPhotos: Bool
    ) -> Result {
        let key = Key(
            revision: snapshot.revision,
            publicKey: snapshot.publicKey,
            orderKey: orderKey,
            requireMatch: requireMatch,
            browsing: browsing,
            photoFilter: photoFilter,
            showMap: showMap,
            loadingPhotos: loadingPhotos,
            query: snapshot.query,
            side: snapshot.side
        )
        if let lastResult, lastKey == key { return lastResult }

        var matchCount = 0
        var unavailableCount = 0
        var hasUnreviewed = false
        var anyPhotos = false
        var hasMatching = false
        var candidates: [MarketListing] = []
        candidates.reserveCapacity(snapshot.listings.count)

        for listing in snapshot.listings {
            if listing.matchesSearch { matchCount += 1 }
            if listing.relevance?.unavailable == true { unavailableCount += 1 }
            if !hasUnreviewed && listing.externalOrder == nil && listing.relevance == nil { hasUnreviewed = true }
            if !anyPhotos && !(listing.imageUrl ?? "").isEmpty { anyPhotos = true }
            if !requireMatch || listing.matchesSearch {
                hasMatching = true
                candidates.append(listing)
            }
        }

        let photoChoice = NativePhotoFilter.resolved(choice: photoFilter, loading: loadingPhotos, anyPhotos: anyPhotos)
        let wantsPhotos = NativePhotoFilter.wantsPhotos(choice: photoChoice, query: snapshot.query, side: snapshot.side, map: showMap)

        let visibleListings: [MarketListing]
        var mappedCount = 0
        if wantsPhotos {
            var filtered: [MarketListing] = []
            filtered.reserveCapacity(candidates.count)
            for listing in candidates {
                if NativePhotoFilter.includes(imageURL: listing.imageUrl, choice: photoChoice, query: snapshot.query, side: snapshot.side, map: showMap, photoless: listing.isBitcoinOffer || listing.isTransportService || listing.mine) {
                    filtered.append(listing)
                    if showMap && listing.hasMapLocation { mappedCount += 1 }
                }
            }
            visibleListings = filtered
        } else {
            visibleListings = candidates
            if showMap {
                for listing in candidates where listing.hasMapLocation { mappedCount += 1 }
            }
        }

        let orderedListings = (!showMap && !visibleListings.isEmpty)
            ? order.arrange(visibleListings, key: orderKey) { browsing && $0.justPosted }
            : []

        let result = Result(
            matchCount: matchCount,
            unavailableCount: unavailableCount,
            hasUnreviewed: hasUnreviewed,
            hasMatching: hasMatching,
            wantsPhotos: wantsPhotos,
            visibleListings: visibleListings,
            orderedListings: orderedListings,
            mappedCount: mappedCount
        )
        lastKey = key
        lastResult = result
        return result
    }
}

struct BrowseView: View {
    @EnvironmentObject private var store: MarketStore
    @Binding var selected: MarketListing?
    @Binding var query: String
    @Binding var side: String
    private var showAllMatches: Bool { store.snapshot.showAllResults == true }
    @AppStorage("market.listLayout") private var listLayout = false
    @State private var showMap = false
    @State private var aiSettings = false
    @State private var filtersPresented = false
    @State private var browseVisibilityID = UUID()
    @FocusState private var searchFocused: Bool
    @Binding var photoFilter: Bool?
    #if os(macOS)
    var desktopSearch: DesktopMarketSearchBar? = nil
    #endif
    private var curationActive: Bool { store.curationActive }
    private var searching: Bool { store.localAIProgress != nil || store.snapshot.searchDiscovery?.loading == true || curationActive && store.busy }
    private func matchSummary(matchCount: Int, unfinishedSearch: Bool) -> String {
        if showAllMatches { return "All listings" }
        if matchCount > 0 { return "\(matchCount) \(matchCount == 1 ? "match" : "matches")" }
        if store.searchPaused { return "Search paused" }
        return searching || unfinishedSearch ? "No matches yet" : "0 matches"
    }
    private func setNetworkOnly(_ enabled: Bool) {
        store.filter(query: store.snapshot.query, side: store.snapshot.side, aiSearch: store.snapshot.aiSearch, networkOnly: enabled, remembered: true)
    }
    private var networkOnly: Bool { store.snapshot.networkOnly ?? true }
    @State private var order = FeedOrder()
    @State private var browseCache = BrowseListingCache()
    private var orderKey: String { [store.snapshot.query, store.snapshot.side, store.snapshot.sort, String(describing: store.snapshot.showAllResults), String(networkOnly), String(describing: photoFilter), String(showMap), String(store.snapshot.feedOrder ?? 0)].joined(separator: "|") }
    var body: some View {
        // A failed Home review never leaves the feed empty: fall back to every listing, as Show all would.
        let homeFallback = store.homeFilterActive && store.searchPaused
        let browsing = store.snapshot.query.isEmpty
        let requireMatch = curationActive && !showAllMatches && !homeFallback
        let isSearching = searching
        let derived = browseCache.resolve(
            snapshot: store.snapshot,
            order: order,
            orderKey: orderKey,
            requireMatch: requireMatch,
            browsing: browsing,
            photoFilter: photoFilter,
            showMap: showMap && !store.demo,
            loadingPhotos: isSearching || store.snapshot.status == "Connecting"
        )
        let wantsPhotos = derived.wantsPhotos
        let visibleListings = derived.visibleListings
        let loadingListings = visibleListings.isEmpty && !store.demo && NativePhotoFilter.loading(underway: store.loadingListings, searching: isSearching, browsing: browsing)
        let unfinishedSearch = curationActive && (store.searchPaused || store.snapshot.searchDiscovery?.hasMore == true || derived.hasUnreviewed)
        let summaryText = matchSummary(matchCount: derived.matchCount, unfinishedSearch: unfinishedSearch)
        let activeFilters = [wantsPhotos, requireMatch, !store.demo && networkOnly].filter { $0 }.count
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                #if os(macOS)
                desktopSearch.padding(.top, 6)
                #else
                HStack(spacing: 10) {
                    Image(systemName: "magnifyingglass").marketFont(size: 17).foregroundStyle(MarketTheme.muted)
                    TextField("Search listings", text: $query, prompt: Text("Search listings").foregroundColor(MarketTheme.muted)).textFieldStyle(.plain).marketFont(size: 14).submitLabel(.search).focused($searchFocused).accessibilityIdentifier("marketSearch")
                        .onSubmit { submitSearch() }
                    if !query.isEmpty { Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(MarketTheme.muted) }.accessibilityLabel("Clear search") }
                }.padding(.horizontal, 16).frame(height: 51).background(MarketTheme.surface.opacity(0.82), in: RoundedRectangle(cornerRadius: 16)).overlay(RoundedRectangle(cornerRadius: 16).stroke(MarketTheme.line, lineWidth: 1))
                #endif
                if store.snapshot.settings.ai.provider == "apple", let reason = store.appleAIUnavailableReason {
                    Text(reason).font(.caption).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("appleAIAvailability")
                }
                if let problem = store.refreshProblem {
                    Text(problem).font(.caption).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("feedRefreshStatus")
                }
                HStack(spacing: 8) {
                    filterChip("Selling", value: "offer", symbol: "tag.fill")
                    filterChip("Buying", value: "request", symbol: "hand.wave.fill")
                    Spacer()
                    Button(activeFilters == 0 ? "Filters" : "Filters (\(activeFilters))") { searchFocused = false; filtersPresented = true }
                        .font(.subheadline).lineLimit(1).minimumScaleFactor(0.5).accessibilityIdentifier("listingFilters")
                }
                if isSearching {
                    HStack {
                        Text(store.homeFilterActive ? "Choosing listings…" : "Searching…").font(.caption).foregroundStyle(MarketTheme.muted)
                        Spacer()
                        Button("Cancel") { store.cancelLocalAI() }.font(.caption)
                    }.accessibilityIdentifier("localAIProgress")
                }
                if store.snapshot.settings.ai.enabled {
                    HStack {
                        if curationActive { Text(store.homeFilterActive ? (loadingListings ? "For you" : "For you · \(summaryText)") : summaryText)
                            .marketFont(size: 12).foregroundStyle(MarketTheme.muted) }
                        Spacer()
                        Button(showAllMatches ? "Show AI selected" : "Show all") {
                            searchFocused = false
                            if showAllMatches && !store.aiSearchEnabled { aiSettings = true }
                            else { store.selectResultView(showAll: !showAllMatches) }
                        }.font(.subheadline).accessibilityIdentifier("resultView")
                    }
                    if homeFallback {
                        Text("Suggestions are unavailable right now, so all listings are shown.").font(.caption).foregroundStyle(MarketTheme.muted)
                    } else if store.searchPaused, let status = store.localAIStatus {
                        Text(status).font(.caption).foregroundStyle(MarketTheme.muted)
                    }
                    if derived.unavailableCount > 0 {
                        Text("AI couldn’t review \(derived.unavailableCount) \(derived.unavailableCount == 1 ? "listing" : "listings"). Choose Show all to search by text.")
                            .font(.caption).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("unreviewedListings")
                    }
                }
                HStack(spacing: 8) {
                    Text(browsing ? "Listings" : "Search results").marketFont(size: 20, weight: .semibold).foregroundStyle(MarketTheme.ink).lineLimit(1).minimumScaleFactor(0.5)
                    Spacer()
                    Menu {
                        Button("Relevance") { searchFocused = false; store.command(["type": "set_sort", "sort": "suggested"]) }
                        Button("Newest") { searchFocused = false; store.command(["type": "set_sort", "sort": "newest"]) }
                    } label: {
                        Image(systemName: "arrow.up.arrow.down").marketFont(size: 15, weight: .semibold).frame(width: 36, height: 36)
                    }.accessibilityLabel("Sort listings").accessibilityValue(store.snapshot.sort == "newest" ? "Newest" : "Relevance").accessibilityIdentifier("listingSort")
                    BrowseViewModeControl(
                        selected: showMap && !store.demo ? 2 : (listLayout ? 1 : 0),
                        includeMap: true,
                        mapEnabled: !store.demo
                    ) { mode in
                        searchFocused = false
                        switch mode {
                        case 0: showMap = false; listLayout = false
                        case 1: showMap = false; listLayout = true
                        case 2: if !store.demo { showMap = true }
                        default: break
                        }
                    }
                    if store.ready && !loadingListings { Text("\(visibleListings.count)").marketFont(size: 11).foregroundStyle(MarketTheme.muted) }
                }.padding(.top, 2)
                if showMap && !store.demo {
                    let mappedCount = derived.mappedCount
                    let mapFitKey = "\(store.snapshot.query)|\(store.snapshot.side)|\(networkOnly)|\(requireMatch)|\(wantsPhotos)"
                    let mapSummary: String = {
                        if visibleListings.isEmpty && store.snapshot.status.hasPrefix("Offline") { return "You’re offline · only saved listings are available." }
                        if loadingListings { return "Loading listings…" }
                        if visibleListings.isEmpty && (!curationActive || homeFallback) && !isSearching && networkOnly { return "No listings from people in your network." }
                        if visibleListings.isEmpty { return isSearching ? "" : (browsing ? "No listings yet." : "No matching listings.") }
                        if mappedCount == 0 { return visibleListings.count == 1 ? "This listing doesn’t have a map location." : "None of these \(visibleListings.count) listings have a map location." }
                        if mappedCount < visibleListings.count { return "\(mappedCount) of \(visibleListings.count) listings have a map location." }
                        return "\(mappedCount) \(mappedCount == 1 ? "listing" : "listings") on map."
                    }()
                    VStack(alignment: .leading, spacing: 10) {
                        if !mapSummary.isEmpty {
                            HStack {
                                Text(mapSummary).font(.caption).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("mapResultSummary")
                                Spacer(minLength: 8)
                                if visibleListings.isEmpty && !loadingListings && (!curationActive || homeFallback) && !isSearching && networkOnly {
                                    Button("Show everyone") { setNetworkOnly(false) }.font(.caption.weight(.semibold))
                                }
                            }
                        }
                        MarketMapView(listings: visibleListings, fitKey: mapFitKey, onSelect: { searchFocused = false; selected = $0 }).frame(height: 440).clipShape(RoundedRectangle(cornerRadius: 20))
                    }
                } else if loadingListings {
                    ProgressView("Loading listings…").tint(MarketTheme.muted).foregroundStyle(MarketTheme.muted)
                        .frame(maxWidth: .infinity).padding(.vertical, 90).accessibilityIdentifier("loadingListings")
                } else if visibleListings.isEmpty && wantsPhotos && derived.hasMatching {
                    // The photo filter starts on, so say so instead of claiming there is nothing here.
                    MarketEmptyState(symbol: "photo.fill", title: "No listings with photos", description: "There are listings without photos.", action: "Show them") { photoFilter = false }
                } else if visibleListings.isEmpty && !store.demo && store.snapshot.status.hasPrefix("Offline") {
                    MarketEmptyState(symbol: "wifi.slash", title: "You’re offline", description: "No message servers are set up, so only saved listings are available. Add a server in Settings under Connection details.")
                } else if visibleListings.isEmpty && (!curationActive || homeFallback) && !store.demo && networkOnly {
                    MarketEmptyState(symbol: browsing ? "square.grid.2x2" : "magnifyingglass", title: browsing ? "No listings yet" : "No results", description: "Only showing listings from people in your network.", action: "Show everyone") { setNetworkOnly(false) }
                } else if visibleListings.isEmpty {
                    MarketEmptyState(symbol: browsing ? "square.grid.2x2" : "magnifyingglass", title: curationActive ? (store.searchPaused ? "Review paused" : isSearching || unfinishedSearch ? "No matches yet" : "No matches") : browsing ? "No listings yet" : "No results", description: curationActive ? "New matches appear as they are reviewed. Choose Show all to search by text." : browsing ? "Sell something or post what you want to buy." : "Try another search or post what you want to buy.")
                } else {
                    LazyVGrid(columns: listLayout ? [GridItem(.flexible())] : marketListingColumns, alignment: .leading, spacing: listLayout ? 12 : 21) {
                        ForEach(derived.orderedListings) { listing in ListingCard(listing: listing, compact: listLayout, open: { selected = listing }, save: { store.save(listing) })
                            .onAppear { order.appeared(listing.id) }.onDisappear { order.disappeared(listing.id) } }
                    }
                }
                if !showMap && !visibleListings.isEmpty && visibleListings.count < 8 && (!curationActive || homeFallback) && !isSearching && !store.demo && networkOnly {
                    // A list this short says what it leaves out.
                    VStack(spacing: 6) {
                        Text("Only showing listings from people in your network.").font(.footnote).foregroundStyle(MarketTheme.muted)
                        Button("Show everyone") { setNetworkOnly(false) }.font(.footnote.weight(.semibold)).accessibilityIdentifier("showEveryoneToo")
                    }.frame(maxWidth: .infinity).padding(.vertical, 10)
                }
                if !showMap && !loadingListings && (store.snapshot.searchDiscovery?.hasMore == true || curationActive && derived.hasUnreviewed) {
                    Button { store.continueSearch() } label: {
                        HStack(spacing: 8) { if isSearching { ProgressView() }; Text(isSearching ? "Loading…" : "Load more").fontWeight(.semibold) }
                            .frame(maxWidth: .infinity).padding(.vertical, 6)
                    }
                        .buttonStyle(.bordered).controlSize(.large)
                        .disabled(isSearching || store.busy)
                        .accessibilityIdentifier("loadMoreListings")
                }
                if store.demo { Text("Sample listings · nothing here will be published").marketFont(size: 10).foregroundStyle(MarketTheme.muted).frame(maxWidth: .infinity).padding(.top, 8).padding(.bottom, 20) }
            }.padding(.horizontal, 23)
                .background(Color.clear.contentShape(Rectangle()).onTapGesture { searchFocused = false })
        }.marketKeyboardDismissal()
            .onAppear { store.setBrowseVisible(true, owner: browseVisibilityID) }
            .onDisappear { store.setBrowseVisible(false, owner: browseVisibilityID) }
            .refreshable { store.command(["type": "refresh"]) }
            .marketPage(isPresented: $aiSettings) { AISettingsView(settings: store.snapshot.settings).marketSheetScope() }
            .sheet(isPresented: $filtersPresented) {
                ListingFiltersView(hasPhotos: Binding(get: { wantsPhotos }, set: { photoFilter = $0 }),
                    canReset: photoFilter != nil || !networkOnly,
                    reset: { photoFilter = nil; if !networkOnly { setNetworkOnly(true) } },
                    setNetworkOnly: setNetworkOnly, ai: store.snapshot.settings.ai)
                    .modifier(MarketSheetScope())
            }
    }
    private func submitSearch() {
        searchFocused = false
        let homeReview = store.homeFilterActive && store.localAIProgress != nil
        switch NativeAIReadiness.searchAction(intentOn: store.snapshot.settings.ai.enabled && store.snapshot.showAllResults != true, ready: store.aiSearchEnabled, busy: store.busy && !homeReview, inference: store.localAIProgress != nil && !homeReview, query: query) {
        case .wait: return
        case .settings: aiSettings = true
        case .ai: if homeReview { store.cancelLocalAI() }; store.searchAI(query: query, side: side)
        case .text: if homeReview { store.cancelLocalAI() }; store.filter(query: query, side: side)
        }
    }
    private func filterChip(_ label: String, value: String, symbol: String) -> some View {
        Button { searchFocused = false; side = value; store.filter(query: store.snapshot.query, side: value, aiSearch: store.snapshot.aiSearch) } label: {
            HStack(spacing: 6) { Image(systemName: symbol).marketFont(size: 11); Text(label).marketFont(size: 12, weight: .medium).lineLimit(1).fixedSize() }
                .foregroundStyle(side == value ? MarketTheme.onAction : MarketTheme.ink).padding(.horizontal, 15).padding(.vertical, 11)
                .background(side == value ? MarketTheme.action : MarketTheme.surface.opacity(0.70), in: Capsule())
        }.accessibilityIdentifier("filter\(label)").accessibilityAddTraits(side == value ? .isSelected : [])
    }
}

private struct ListingFiltersView: View {
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var store: MarketStore
    @Binding var hasPhotos: Bool
    let canReset: Bool
    let reset: () -> Void
    let setNetworkOnly: (Bool) -> Void
    @State var ai: AISettings

    var body: some View {
        ScrollView { VStack(alignment: .leading, spacing: 22) {
            HStack {
                Text("Filters").marketFont(size: 22, weight: .semibold)
                Spacer()
                Button("Done") { store.saveHomeFilter(enabled: ai.curateFeed, prompt: ai.interests); dismiss() }.marketFont(size: 16, weight: .semibold)
                    .accessibilityIdentifier("closeListingFilters")
            }
            if store.curationActive && store.snapshot.showAllResults != true { Text("AI selection is on.").font(.caption) }
            if let terms = store.snapshot.relatedSearchTerms, !terms.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Also searched for").font(.headline)
                    Text(terms.joined(separator: " · ")).font(.subheadline)
                }
            }
            // Related switches share one card so they line up.
            VStack(spacing: 0) {
                if !store.demo {
                    Toggle(isOn: Binding(get: { store.snapshot.networkOnly ?? true }, set: setNetworkOnly)) { Label("In my network", systemImage: "person.2.fill") }
                        .toggleStyle(.switch).padding(16).accessibilityIdentifier("networkFilter")
                    Divider().padding(.leading, 52)
                }
                Toggle(isOn: $hasPhotos) { Label("Has photos", systemImage: "photo.fill") }
                    .toggleStyle(.switch).padding(16)
                    .accessibilityIdentifier("hasPhotosFilter")
            }.background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 16))
            VStack(alignment: .leading, spacing: 10) {
                Toggle(isOn: $ai.curateFeed) { Label("Home feed", systemImage: "sparkles") }.accessibilityIdentifier("homeFeedFilter")
                Text("What would you like to see?").font(.subheadline)
                TextField("Inspiring, positive and useful listings", text: $ai.interests, axis: .vertical)
                    .lineLimit(4...7).marketField().accessibilityIdentifier("homeFeedPrompt")
                    .onChange(of: ai.interests) { value in if value.count > 1000 { ai.interests = String(value.prefix(1000)) } }
                Text("Uses your selected AI when enabled. Search keeps its own query.").font(.caption).foregroundStyle(MarketTheme.muted)
            }.padding(16).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 16))
            Button("Reset", action: reset).disabled(!canReset)
                .accessibilityIdentifier("resetListingFilters")
        }.padding(24) }.foregroundStyle(MarketTheme.ink).tint(MarketTheme.action)
            .background(MarketTheme.paper)
        #if os(macOS)
            .frame(width: 460, height: 460)
        #else
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        #endif
    }
}

private struct BrowseViewModeControl: View {
    let selected: Int
    var includeMap = false
    var mapEnabled = true
    let onSelect: (Int) -> Void
    private var options: [(symbol: String, label: String, enabled: Bool)] {
        var items = [("square.grid.2x2.fill", "Show as grid", true), ("list.bullet", "Show as list", true)]
        if includeMap { items.append(("map.fill", "Show map", mapEnabled)) }
        return items
    }
    var body: some View {
        HStack(spacing: 2) {
            ForEach(Array(options.enumerated()), id: \.offset) { index, item in
                let active = selected == index
                Button { onSelect(index) } label: {
                    Image(systemName: item.symbol)
                        .marketFont(size: 13, weight: .semibold)
                        .frame(width: 32, height: 28)
                        .foregroundStyle(active ? MarketTheme.onAction : MarketTheme.muted.opacity(item.enabled ? 1 : 0.35))
                        .background(active ? MarketTheme.action : Color.clear, in: RoundedRectangle(cornerRadius: 8))
                }
                .buttonStyle(.plain)
                .disabled(!item.enabled)
                .accessibilityLabel(item.label)
                .accessibilityAddTraits(active ? .isSelected : [])
            }
        }
        .padding(3)
        .background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 11))
        .overlay(RoundedRectangle(cornerRadius: 11).stroke(MarketTheme.line, lineWidth: 1))
    }
}

private struct ListingLayoutButton: View {
    @Binding var listLayout: Bool
    var body: some View {
        BrowseViewModeControl(selected: listLayout ? 1 : 0, includeMap: false) { listLayout = $0 == 1 }
    }
}

struct ListingCard: View {
    let listing: MarketListing
    var compact = false
    let open: () -> Void
    let save: () -> Void
    var body: some View {
        let layout = compact ? AnyLayout(HStackLayout(alignment: .center, spacing: 12)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
        layout {
            Button(action: open) {
                Rectangle().fill(MarketTheme.surface).aspectRatio(1, contentMode: .fit)
                    .overlay {
                        if let order = listing.externalOrder {
                            VStack(spacing: 4) {
                                Image(systemName: "bitcoinsign.circle.fill")
                                Text(order.platform).font(.caption).lineLimit(1)
                            }.foregroundStyle(MarketTheme.muted)
                        } else if let urlString = listing.imageUrl, let url = URL(string: urlString) {
                            #if os(macOS)
                            let targetSize = compact ? CGSize(width: 86, height: 86) : CGSize(width: 320, height: 320)
                            #else
                            let targetSize = compact ? CGSize(width: 86, height: 86) : CGSize(width: 220, height: 220)
                            #endif
                            CachedAsyncImage(url: url, targetSize: targetSize) { image in
                                image.resizable().scaledToFit()
                            } placeholder: {
                                ListingPlaceholder(category: listing.category)
                            }
                        } else { ListingPlaceholder(category: listing.category) }
                    }
                    .overlay(alignment: .bottomLeading) {
                        if !compact && listing.side == "request" { Text("BUYING").marketFont(size: 8, weight: .bold).tracking(0.8).foregroundStyle(MarketTheme.artworkInk).padding(.horizontal, 8).padding(.vertical, 6).background(.white.opacity(0.90), in: Capsule()).padding(10) }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 19))
                    .frame(width: compact ? 86 : nil, height: compact ? 86 : nil)
            }.buttonStyle(.plain).accessibilityLabel("View \(listing.title)").accessibilityIdentifier("listingOpen")
                .overlay(alignment: .topTrailing) {
                    Button(action: save) { Image(systemName: listing.saved ? "heart.fill" : "heart").marketFont(size: 13, weight: .medium).foregroundStyle(MarketTheme.artworkInk).frame(width: 32, height: 32).background(.white.opacity(0.91), in: Circle()) }.buttonStyle(.plain).padding(9)
                        .accessibilityLabel(listing.saved ? "Unsave \(listing.title)" : "Save \(listing.title)")
                }
            MarketTranslation(fields: [AttributedString(listing.title)], context: listing.title + "\n" + listing.description) { fields in
                Button(action: open) {
                    VStack(alignment: .leading, spacing: 5) {
                        Text(fields[0]).marketFont(size: 14, weight: .medium).foregroundStyle(MarketTheme.ink).lineLimit(2).multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
                        Text(listing.formattedPrice).marketFont(size: 18, weight: .semibold).foregroundStyle(MarketTheme.ink)
                        if let terms = listing.escrow?.bitcoinTerms { Text(terms).font(.caption).foregroundStyle(MarketTheme.muted) }
                        if let order = listing.externalOrder { Text(order.methods).font(.caption).foregroundStyle(MarketTheme.muted).lineLimit(1) }
                        else { HStack(spacing: 3) { Image(systemName: "mappin").marketFont(size: 9); Text(listing.placeLabel).lineLimit(1) }.marketFont(size: 10).foregroundStyle(MarketTheme.muted) }
                    }.padding(.horizontal, 2)
                }.buttonStyle(.plain)
            }
        }.accessibilityElement(children: .contain)
    }
}

struct SavedView: View {
    @EnvironmentObject private var store: MarketStore
    @AppStorage("market.listLayout") private var listLayout = false
    @Binding var selected: MarketListing?
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 23) {
                HStack { Text("Saved listings").marketFont(size: 30, weight: .medium).tracking(-1).foregroundStyle(MarketTheme.ink); Spacer(); ListingLayoutButton(listLayout: $listLayout) }
                let saved = store.snapshot.savedListings ?? store.snapshot.listings.filter(\.saved)
                if saved.isEmpty { MarketEmptyState(symbol: "heart", title: "No saved listings", description: "Save a listing to find it here.") }
                else { LazyVGrid(columns: listLayout ? [GridItem(.flexible())] : marketListingColumns, spacing: listLayout ? 12 : 22) { ForEach(saved) { listing in ListingCard(listing: listing, compact: listLayout, open: { selected = listing }, save: { store.save(listing) }) } } }
            }.padding(23)
        }
    }
}

struct ProfileNameEntryView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @FocusState private var nameFocused: Bool
    @State private var existingProfile = false
    /// The name to change, once there is a profile. Nothing means that this sets one up.
    var current: String?
    private var editing: Bool { current != nil }
    private var made: String { NativeProfileNames.name(seed: store.snapshot.publicKey) }
    private func close() { if !editing { store.dismissProfileSetup() }; dismiss() }
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 22) {
                    IrisMark().frame(width: 56, height: 56)
                    Text("What should we call you?")
                        .marketFont(size: 28, weight: .semibold)
                        .multilineTextAlignment(.center)
                    VStack(alignment: .leading, spacing: 8) {
                        Text(editing ? "Your name" : "Your name (optional)").font(.subheadline).foregroundStyle(MarketTheme.muted)
                        TextField(made, text: $name)
                            .textContentType(.nickname).submitLabel(.continue).textFieldStyle(.plain).focused($nameFocused)
                            .padding(.horizontal, 16).padding(.vertical, 14)
                            .background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 14))
                            .overlay(RoundedRectangle(cornerRadius: 14).stroke(MarketTheme.line, lineWidth: 1))
                            .accessibilityLabel(editing ? "Your name" : "Your name (optional)").accessibilityIdentifier("profileName").onSubmit { complete() }
                        Text(editing ? "Everyone sees this name." : "Everyone sees this name. Leave it empty to be called \(made). You can change it later.")
                            .font(.footnote).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                    Button(editing ? "Save" : "Continue") { complete() }
                        .buttonStyle(PrimaryButton(fullWidth: true))
                        .disabled(store.busy || !store.ready || editing && (chosen.isEmpty || chosen == current))
                        .accessibilityIdentifier("completeProfileName")
                    if !editing {
                        HStack(spacing: 12) {
                            Rectangle().fill(MarketTheme.line).frame(height: 1)
                            Text("or").font(.footnote).foregroundStyle(MarketTheme.muted)
                            Rectangle().fill(MarketTheme.line).frame(height: 1)
                        }
                        Button("I already have a profile") { nameFocused = false; existingProfile = true }
                            .marketFont(size: 15, weight: .semibold)
                            .frame(maxWidth: .infinity)
                    }
                    MarketInlineError()
                }
                .frame(maxWidth: 380)
                .padding(.horizontal, 24).padding(.vertical, 36)
                .frame(maxWidth: .infinity)
            }
            .background(MarketTheme.paper)
            .marketKeyboardDismissal()
            .navigationTitle("Your name").marketInlineTitle()
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { nameFocused = false; close() } } }
            .sheet(isPresented: $existingProfile) { AccountSignInView().environmentObject(store).marketSheetFrame() }
            .onChange(of: store.snapshot.profileNameRequired) { required in if required != true && !editing { close() } }
            .onAppear { if let current, name.isEmpty { name = current }; if !editing { store.signingIn = true } }.onDisappear { if !editing { store.signingIn = false } }
            .task {
                #if os(macOS)
                nameFocused = true
                #endif
            }
        }
    }
    private var chosen: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private func complete() {
        guard store.ready && !store.busy && !(editing && chosen.isEmpty) else { return }
        store.command(["type": "update_profile", "name": chosen]) { success in if success { close() } }
    }
}
