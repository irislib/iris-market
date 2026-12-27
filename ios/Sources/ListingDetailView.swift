import SwiftUI

struct ListingDetailView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.scenePhase) private var scenePhase
    let listing: MarketListing
    var justPublished = false
    /// Set when an order or the basket continues in Orders.
    var toOrders: Binding<Bool>? = nil
    @State private var chat: NewChat?
    #if os(macOS)
    var desktopSearch: DesktopMarketSearchBar? = nil
    var onDesktopBack: (() -> Void)? = nil
    #endif
    @State private var expiryClockStart = Date()
    @State private var readListingID = ""
    @State private var readResumedAt: Date? = nil
    @State private var readAccumulatedMs: Double = 0
    @State private var invitation = false
    @State private var showEscrow = false
    @State private var openedOffer: String?
    /// Whoever has already sent an offer comes back to that one instead of a new form.
    private func sentOffer(for current: MarketListing) -> String? {
        let id = current.id
        return store.unorderedTrades.first { !$0.past && $0.deal.provider != store.snapshot.publicKey && [id, "30402:" + id].contains($0.deal.listingId) }?.id
    }
    @State private var closing = false
    @State private var editing = false
    @State private var authorProfile = false
    @State private var checkingOut = false
    @State private var orderRequested = false
    @State private var selectedVariation: MarketListing? = nil
    @State private var cachedDescriptionSource: String? = nil
    @State private var cachedDescriptionExternal = false
    @State private var cachedDescription = AttributedString()
    /// News about posting it is old once its owner changed it.
    @State private var edited = false
    private var activeID: String { selectedVariation?.id ?? listing.id }
    private var latest: MarketListing? {
        let snapshot = store.snapshot
        for known in [snapshot.listings, snapshot.savedListings ?? [], snapshot.opened ?? []] {
            if let listing = known.first(where: { $0.id == activeID }) { return listing }
        }
        return store.snapshot.listingVariations?.listing(for: activeID)
            ?? store.snapshot.profileListings?.listings.first { $0.id == activeID }
            ?? store.snapshot.profileListings?.collections?.lazy.flatMap(\.members).compactMap(\.listing).first { $0.id == activeID }
    }
    private func link(for current: MarketListing) -> URL? {
        store.demo || current.externalOrder != nil ? nil : listingLink(id: current.id).flatMap(URL.init(string:))
    }
    private func liveNotice(for current: MarketListing) -> some View {
        let waiting = current.delivery == "queued"
        return HStack(alignment: .top, spacing: 12) {
            Image(systemName: waiting ? "paperplane.circle.fill" : "checkmark.circle.fill").marketFont(size: 22).foregroundStyle(MarketTheme.green)
            VStack(alignment: .leading, spacing: 4) {
                Text(waiting ? "Sending your listing…" : "Your listing is live").marketFont(size: 16, weight: .semibold)
                Text(waiting ? "It goes out as soon as you’re connected. You can leave this page." : store.snapshot.people[store.snapshot.publicKey]?.connection.followDistance == nil ? "Share it with the people you want to reach. Others find it once someone in their network follows you." : "Orders and questions arrive in your inbox.").marketFont(size: 14).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
            }
        }.padding(16).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.mint, in: RoundedRectangle(cornerRadius: 18)).accessibilityElement(children: .combine).accessibilityIdentifier("listingIsLive")
    }
    private func activeVariations(for current: MarketListing) -> MarketListingVariations? {
        guard let group = current.variationGroupID,
              let variations = store.snapshot.listingVariations,
              variations.groupId == group,
              !variations.choices.isEmpty else { return nil }
        return variations
    }
    private func selectVariation(_ target: MarketListing, currentID: String) {
        guard target.id != currentID else { return }
        selectedVariation = target
        store.loadVariations(target.id)
    }
    private static func formatDescription(_ raw: String, isExternal: Bool) -> AttributedString {
        guard !isExternal else { return AttributedString(raw) }
        guard var parsed = try? AttributedString(markdown: raw, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) else {
            return AttributedString(raw)
        }
        // Only permit plain HTTPS links without embedded credentials; strip all other URI schemes.
        for run in parsed.runs {
            if let url = run.link {
                let allowed = url.scheme?.lowercased() == "https" && url.host != nil && url.user == nil && url.password == nil
                if !allowed { parsed[run.range].link = nil }
            }
        }
        return parsed
    }
    private func formattedDescription(for current: MarketListing) -> AttributedString {
        let isExternal = current.externalOrder != nil
        if cachedDescriptionSource == current.description && cachedDescriptionExternal == isExternal {
            return cachedDescription
        }
        return Self.formatDescription(current.description, isExternal: isExternal)
    }
    private func updateFormattedDescription(for current: MarketListing) {
        let raw = current.description
        let isExternal = current.externalOrder != nil
        guard cachedDescriptionSource != raw || cachedDescriptionExternal != isExternal else { return }
        cachedDescriptionSource = raw
        cachedDescriptionExternal = isExternal
        cachedDescription = Self.formatDescription(raw, isExternal: isExternal)
    }
    /// Its seller closed it, or its time ran out, while this page was open.
    private func isGone(_ current: MarketListing) -> Bool { !current.mine && store.snapshot.gone?.contains { $0.id == current.id } == true }
    private func goneNotice(for current: MarketListing) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("No longer available").marketFont(size: 16, weight: .semibold)
            Text("You can still message \((store.snapshot.people[current.author] ?? .unnamed(current.author)).displayName).").marketFont(size: 14).foregroundStyle(MarketTheme.muted)
        }.padding(16).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 18)).accessibilityElement(children: .combine).accessibilityIdentifier("listingGone")
    }
    private func pauseReadTimer() {
        guard let started = readResumedAt else { return }
        readAccumulatedMs = min(45_000, readAccumulatedMs + max(0, Date().timeIntervalSince(started) * 1_000))
        readResumedAt = nil
    }
    private func beginRead(id: String, mine: Bool) {
        finishRead()
        guard !id.isEmpty, !mine else { return }
        readListingID = id
        readAccumulatedMs = 0
        readResumedAt = scenePhase == .active ? Date() : nil
        store.recordListingView(id)
    }
    private func finishRead() {
        pauseReadTimer()
        let id = readListingID
        let dwell = UInt64(readAccumulatedMs.rounded())
        readListingID = ""
        readAccumulatedMs = 0
        if !id.isEmpty && dwell >= 4_000 {
            store.recordListingView(id, dwellMs: dwell)
        }
    }
    private func closeListing() {
        #if os(macOS)
        if let onDesktopBack { onDesktopBack(); return }
        #endif
        dismiss()
    }
    /// A basket orders several listings from one seller together; once added, it opens the basket.
    /// Opens a private conversation with the person who posted this.
    private func messageButton(_ label: String, for current: MarketListing, dark: Bool = true) -> some View {
        Button {
            store.command(["type": "contact", "author": current.author, "listing_id": current.id]) { success in
                if success { chat = .about(current, snapshot: store.snapshot) }
            }
        } label: { Label(label, systemImage: "bubble.left.fill") }
            .buttonStyle(PrimaryButton(dark: dark)).disabled(store.demo || store.busy || !store.snapshot.messagingReady).accessibilityIdentifier("privateEnquiry")
    }
    @ViewBuilder private func basketButton(for current: MarketListing) -> some View {
        if store.inBasket(current) {
            Button { closeListing(); toOrders?.wrappedValue = true } label: { Label(toOrders == nil ? "In basket" : "View basket", systemImage: "basket.fill").lineLimit(1).minimumScaleFactor(0.8).frame(maxWidth: .infinity) }
                .buttonStyle(PrimaryButton(dark: false, fullWidth: true)).disabled(toOrders == nil).accessibilityIdentifier("viewBasket")
        } else {
            Button { store.addToBasket(current) } label: { Label("Add to basket", systemImage: "basket.fill").lineLimit(2).minimumScaleFactor(0.7).frame(maxWidth: .infinity) }
                .buttonStyle(PrimaryButton(dark: false, fullWidth: true)).disabled(store.busy).accessibilityIdentifier("addToBasket")
        }
    }
    var body: some View {
        let resolvedLatest = self.latest
        let current = resolvedLatest ?? selectedVariation ?? listing
        let link = self.link(for: current)
        let gone = self.isGone(current)
        let quoteAvailable = listing.externalOrder == nil || resolvedLatest != nil
        let descriptionText = self.formattedDescription(for: current)
        let variations = self.activeVariations(for: current)
        let offer = (!gone && store.snapshot.settings.escrowUi && current.escrow != nil && (current.isBitcoinOffer || current.side == "request") && !current.mine && !store.demo) ? self.sentOffer(for: current) : nil
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 23) {
                    #if os(macOS)
                    HStack(spacing: 12) { MarketPageBackButton(action: onDesktopBack); desktopSearch }
                    #endif
                    if justPublished && !edited && current.mine { liveNotice(for: current) }
                    if gone { goneNotice(for: current) }
                    if current.externalOrder == nil { ListingPhotosView(listing: current).id(current.id) }
                    HStack { Text(current.isBitcoinOffer ? (current.side == "request" ? "BUYING BITCOIN" : "SELLING BITCOIN") : (current.side == "request" ? "BUYING" : current.kindLabel.uppercased())).marketFont(size: 10, weight: .bold).tracking(1.5).foregroundStyle(MarketTheme.green); Spacer(); Text(current.delivery == "queued" ? "Waiting to send" : current.delivery == "failed" ? "Not sent" : "").font(.caption).foregroundStyle(MarketTheme.muted) }
                    MarketTranslation(fields: [AttributedString(current.title), descriptionText]) { fields in
                        VStack(alignment: .leading, spacing: 23) {
                            Text(fields[0]).marketFont(size: 32, weight: .medium).tracking(-0.7).foregroundStyle(MarketTheme.ink)
                            HStack { Text(current.formattedPrice).marketFont(size: 28, weight: .semibold); Spacer(); Label(current.placeLabel, systemImage: "mappin.circle.fill").marketFont(size: 13).foregroundStyle(MarketTheme.muted) }.foregroundStyle(MarketTheme.ink)
                            if let delivery = current.deliveryCharge { Text(delivery.sentence).marketFont(size: 15).foregroundStyle(MarketTheme.muted).padding(.top, -15).accessibilityIdentifier("listingDeliveryCost") }
                            if let variations {
                                ListingVariationsView(variations: variations, current: current) { selectVariation($0, currentID: current.id) }
                            }
                            if !store.demo && !gone, let protection = current.protection {
                                Label { Text("**\(current.mine ? "You offer protected payment" : "Protected payment available").** \(protection)") } icon: { Image(systemName: "checkmark.shield.fill").foregroundStyle(MarketTheme.green) }
                                    .marketFont(size: 14).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("protectedPaymentAvailable")
                            }
                            if let terms = current.escrow?.bitcoinTerms { Text(terms).font(.subheadline).foregroundStyle(MarketTheme.muted) }
                            if let deadline = current.expiresAt {
                                TimelineView(.periodic(from: expiryClockStart, by: 60)) { context in
                                    Text(NativeListingExpiry.detail(deadline: deadline, now: Int64(context.date.timeIntervalSince1970))).marketFont(size: 13).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("listingExpiryDetail")
                                }
                            } else {
                                Text(NativeListingExpiry.detail(deadline: nil, now: 0)).marketFont(size: 13).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("listingExpiryDetail")
                            }
                            if let quote = current.externalOrder { Text(quote.platform).font(.subheadline).foregroundStyle(MarketTheme.muted) }
                            else { Button { authorProfile = true } label: {
                                UserRow(person: store.snapshot.people[current.author] ?? .unnamed(current.author))
                            }.accessibilityIdentifier("listingAuthor") }
                            Rectangle().fill(MarketTheme.line).frame(height: 1)
                            Text(fields[1]).marketFont(size: 16).lineSpacing(6).foregroundStyle(MarketTheme.ink.opacity(0.90)).textSelection(.enabled)
                        }
                    }
                    if current.externalOrder == nil { ReviewsView(target: current.aboutPerson ? current.author : current.reviewAddress, product: !current.aboutPerson) }
                    if let relevance = current.relevance { Label(relevance.reason, systemImage: "sparkles").marketFont(size: 13).foregroundStyle(MarketTheme.green).padding(15).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.mint.opacity(0.4), in: RoundedRectangle(cornerRadius: 16)) }
                    MarketInlineError()
                    if !gone && store.snapshot.settings.escrowUi && current.escrow != nil && (current.isBitcoinOffer || current.side == "request") && !current.mine && !store.demo {
                        Button { openedOffer = offer; showEscrow = true } label: { Label(offer == nil ? "Arrange protected payment" : "See your protected payment", systemImage:"lock.shield.fill") }
                            .disabled(!store.snapshot.messagingReady)
                    }
                    if let quote = current.externalOrder {
                        Button("Copy link") { MarketPlatform.copyToClipboard(quote.link) }
                    } else if current.mine {
                        if let link { ShareLink(item: link) { Label("Share listing", systemImage: "square.and.arrow.up.fill") }.buttonStyle(PrimaryButton()).accessibilityIdentifier("shareOwnListing") }
                        if !current.isBitcoinOffer {
                            Button("Edit listing") { editing = true }.buttonStyle(PrimaryButton(dark: false)).disabled(!store.snapshot.canSign).accessibilityIdentifier("editListing")
                        }
                        Button("Mark as unavailable") { closing = true }.marketFont(size: 15, weight: .semibold).frame(maxWidth: .infinity).padding(.vertical, 6)
                            .alert("Mark this listing as unavailable?", isPresented: $closing) {
                                Button("Mark as unavailable", role: .destructive) { store.command(["type": "close", "id": current.id]) { if $0 { closeListing() } } }
                                Button("Cancel", role: .cancel) {}
                            } message: { Text("People can no longer order it. Orders you already have stay open.") }
                    } else if current.side == "offer" && !current.isBitcoinOffer {
                        // Buy is pinned at the bottom with the price (below), as on Android and shop apps.
                        if store.demo { Text("Ordering is unavailable in preview mode.").marketFont(size: 12).foregroundStyle(MarketTheme.muted) }
                        else { messageButton(current.isTransportService ? "Message" : "Message seller", for: current, dark: false) }
                    } else {
                        messageButton(!current.isBitcoinOffer ? "Respond" : current.side == "offer" ? "Message seller" : "Message buyer", for: current)
                        Text(store.demo ? "Messages are unavailable in preview mode." : "Your conversation stays private.").marketFont(size: 12).foregroundStyle(MarketTheme.muted).multilineTextAlignment(.center).frame(maxWidth: .infinity)
                        Button("Connect with an invitation instead") { invitation = true }.marketFont(size: 12).frame(maxWidth: .infinity)
                    }
                    if !store.demo && !gone && !current.mine && current.externalOrder == nil && current.side == "offer" {
                        MerchantNoticeButton(listingID: current.id)
                            .id([current.id, store.snapshot.publicKey])
                    }
                }.padding(23)
            }.background(MarketTheme.paper)
                .safeAreaInset(edge: .bottom) {
                    if !gone && current.externalOrder == nil && !current.mine && current.side == "offer" && !current.isBitcoinOffer {
                        // Side by side, very large words would break in the middle.
                        let large = textSize.isAccessibilitySize
                        (large ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 16))) {
                            // With a basket button the bar keeps both actions and the page shows the price.
                            if !store.demo && !current.price.isEmpty && !current.isTransportService { basketButton(for: current) }
                            else if !large { Text(current.formattedPrice).marketFont(size: 20, weight: .semibold).lineLimit(1).minimumScaleFactor(0.7) }
                            Button { checkingOut = true } label: { Label(current.transportType?.requestLabel ?? "Buy", systemImage: current.transportType == nil ? "bag.fill" : "car.fill").lineLimit(large ? 1 : nil).minimumScaleFactor(large ? 0.7 : 1).frame(maxWidth: .infinity) }
                                .buttonStyle(PrimaryButton()).disabled(store.demo || store.busy || !store.snapshot.messagingReady).accessibilityIdentifier("buyListing")
                        }.dynamicTypeSize(...DynamicTypeSize.accessibility1).padding(.horizontal, 23).padding(.vertical, 12).frame(maxWidth: .infinity).background { Rectangle().fill(.bar).ignoresSafeArea(edges: .bottom) }
                    }
                }
                #if os(macOS)
                // Only while this page is on top: a page above it would lose its own Back button.
                .navigationBarBackButtonHidden(!(showEscrow || authorProfile || invitation || checkingOut || chat != nil))
                #endif
                .onChange(of: quoteAvailable) { available in if !available { closeListing() } }
                .onAppear {
                    updateFormattedDescription(for: current)
                    beginRead(id: current.id, mine: current.mine)
                    if current.variationGroupID != nil { store.loadVariations(current.id) }
                }
                .onChange(of: current.description) { _ in updateFormattedDescription(for: current) }
                .onChange(of: current.externalOrder != nil) { _ in updateFormattedDescription(for: current) }
                .onChange(of: listing.id) { nextID in
                    selectedVariation = nil
                    if listing.variationGroupID != nil {
                        store.loadVariations(nextID)
                    } else if let groupID = store.snapshot.listingVariations?.groupId {
                        store.closeVariations(groupID)
                    }
                }
                .onChange(of: current.id) { nextID in if nextID != readListingID { beginRead(id: nextID, mine: current.mine) } }
                .onChange(of: scenePhase) { phase in
                    if phase == .active {
                        if !readListingID.isEmpty && readResumedAt == nil { readResumedAt = Date() }
                    } else {
                        pauseReadTimer()
                    }
                }
                .onDisappear {
                    finishRead()
                    if let groupID = current.variationGroupID { store.closeVariations(groupID) }
                }
                .task(id: current.expiresAt) {
                    guard current.externalOrder != nil, let deadline = current.expiresAt else { return }
                    let delay = Double(deadline) - Date().timeIntervalSince1970
                    if delay > 0 { try? await Task.sleep(for: .seconds(min(delay, 86400 * 365))) }
                    if !Task.isCancelled && Double(deadline) <= Date().timeIntervalSince1970 { closeListing() }
                }
                .marketPage(isPresented: $showEscrow) { MarketplaceEscrowView(listingID: openedOffer == nil ? current.id : nil, tradeID: openedOffer).marketSheetScope() }
                .marketPage(isPresented: $authorProfile) { AuthorProfileView(author: current.author).marketSheetScope() }.navigationTitle("Listing").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton { closeListing() } }; ToolbarItemGroup(placement: .confirmationAction) {
                    if let link { ShareLink(item: link) { Image(systemName: "square.and.arrow.up.fill") }.accessibilityLabel("Share listing").accessibilityIdentifier("shareListing") }
                    if !current.mine { Button { store.save(current) } label: { Image(systemName: current.saved ? "heart.fill" : "heart") }.accessibilityLabel("Save listing") }
                } }
                .marketPage(isPresented: $editing) { ListingEditView(listing: current) { edited = true }.marketSheetScope() }
                .marketPage(isPresented: $invitation) { InvitationView().marketSheetScope() }
                .marketPage(item: $chat) { NewChatView(chat: $0) }
                .marketPage(isPresented: $checkingOut, onDismiss: { if orderRequested { closeListing(); toOrders?.wrappedValue = true } }) { OrderReviewView(listing: current, requested: $orderRequested).marketSheetScope() }
        }
    }
}

private struct ListingVariationsView: View {
    let variations: MarketListingVariations
    let current: MarketListing
    let onSelect: (MarketListing) -> Void

    private func isAxisSelected(_ axis: MarketVariationAxis, _ option: MarketVariationAxisOption) -> Bool {
        if current.id == variations.activeId { return option.selected }
        return current.specs?.first { $0.name == axis.name }?.value == option.value
    }

    @ViewBuilder private func chip(label: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .marketFont(size: 13, weight: selected ? .semibold : .medium)
                .foregroundStyle(selected ? MarketTheme.onAction : MarketTheme.ink)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(selected ? MarketTheme.action : MarketTheme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(selected ? MarketTheme.action : MarketTheme.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !variations.axes.isEmpty {
                ForEach(variations.axes) { axis in
                    VStack(alignment: .leading, spacing: 7) {
                        Text(axis.name)
                            .marketFont(size: 13, weight: .semibold)
                            .foregroundStyle(MarketTheme.muted)
                        VariationChipFlow(spacing: 8) {
                            ForEach(axis.options) { option in
                                chip(label: option.value, selected: isAxisSelected(axis, option)) {
                                    if let target = variations.listing(for: option.listingId) {
                                        onSelect(target)
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                VStack(alignment: .leading, spacing: 7) {
                    Text("Options")
                        .marketFont(size: 13, weight: .semibold)
                        .foregroundStyle(MarketTheme.muted)
                    VariationChipFlow(spacing: 8) {
                        ForEach(variations.choices) { choice in
                            chip(label: choice.label, selected: choice.listing.id == current.id) {
                                onSelect(choice.listing)
                            }
                        }
                    }
                }
            }
        }
        .accessibilityIdentifier("listingVariations")
    }
}

private struct VariationChipFlow: Layout {
    var spacing: CGFloat = 8
    private func arrange(_ subviews: Subviews, width: CGFloat) -> (CGSize, [CGPoint]) {
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, used: CGFloat = 0
        var positions: [CGPoint] = []
        for view in subviews {
            let size = view.sizeThatFits(ProposedViewSize(width: width, height: nil))
            if x > 0 && x + size.width > width { x = 0; y += rowHeight + spacing; rowHeight = 0 }
            positions.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            used = max(used, x - spacing)
            rowHeight = max(rowHeight, size.height)
        }
        return (CGSize(width: used, height: y + rowHeight), positions)
    }
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(subviews, width: proposal.width ?? 320).0
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let positions = arrange(subviews, width: bounds.width).1
        for (view, point) in zip(subviews, positions) {
            view.place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y), proposal: ProposedViewSize(width: bounds.width, height: nil))
        }
    }
}

extension View {
    /// Apply editor dimensions at the sheet boundary, without the default narrow sheet frame.
    @ViewBuilder func marketListingEditorSheetScope() -> some View {
        #if os(macOS)
        frame(maxWidth: 800, maxHeight: .infinity).frame(maxWidth: .infinity)
        #else
        marketSheetScope()
        #endif
    }
}

private struct MerchantNoticeButton: View {
    @EnvironmentObject private var store: MarketStore
    let listingID: String
    @State private var status = ""
    @State private var requested = false
    @State private var problem = false
    private var offline: Bool { store.snapshot.status.hasPrefix("Offline") }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if status == "available" {
                Button("Notify seller anonymously") { requested = true }
                    .disabled(requested).accessibilityIdentifier("merchantNotice")
                Text("Sends “Someone wants to buy from you on market.iris.to. Open Iris Market to set up private messaging.”")
            } else if status == "queued" {
                Text("Sending the notice…")
            } else if status == "sent" {
                Text("Notice sent.")
            }
            if problem { Text("Could not save the notice. Try again.") }
        }
        .font(.footnote)
        .task(id: "\(requested)|\(offline)") {
            do {
                let shouldSend = requested && status != "queued" && status != "sent"
                if shouldSend { problem = false }
                status = try await store.merchantNotice(listingID: listingID, send: shouldSend)
                var delay: Double = 2
                while status == "queued" && !offline {
                    try await Task.sleep(for: .seconds(delay))
                    delay = min(15, delay * 2)
                    status = try await store.merchantNotice(listingID: listingID, send: false)
                }
            } catch {
                if requested && !Task.isCancelled { requested = false; problem = true }
            }
        }
    }
}
