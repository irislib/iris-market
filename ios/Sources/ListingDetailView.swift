import SwiftUI

struct ListingDetailView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    let listing: MarketListing
    var onContact: (() -> Void)? = nil
    var onOrder: (() -> Void)? = nil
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
    @State private var authorProfile = false
    private enum Checkout: String, Identifiable { case direct, escrow; var id: Self { self } }
    @State private var checkout: Checkout?
    @State private var orderRequested = false
    @State private var selectedVariation: MarketListing? = nil
    private var activeID: String { selectedVariation?.id ?? listing.id }
    private var latest: MarketListing? {
        store.snapshot.listings.first { $0.id == activeID }
            ?? store.snapshot.savedListings?.first { $0.id == activeID }
            ?? store.snapshot.listingVariations?.listing(for: activeID)
            ?? store.snapshot.profileListings?.listings.first { $0.id == activeID }
            ?? store.snapshot.profileListings?.collections?.lazy.flatMap(\.members).compactMap(\.listing).first { $0.id == activeID }
    }
    private var current: MarketListing { latest ?? selectedVariation ?? listing }
    private var activeVariations: MarketListingVariations? {
        guard let group = current.variationGroupID,
              let variations = store.snapshot.listingVariations,
              variations.groupId == group,
              !variations.choices.isEmpty else { return nil }
        return variations
    }
    private func selectVariation(_ target: MarketListing) {
        guard target.id != current.id else { return }
        selectedVariation = target
        store.loadVariations(target.id)
    }
    private var formattedDescription: AttributedString {
        guard current.externalOrder == nil else { return AttributedString(current.description) }
        guard var parsed = try? AttributedString(markdown: current.description, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) else {
            return AttributedString(current.description)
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
    private var quoteAvailable: Bool { listing.externalOrder == nil || latest != nil }
    private func pauseReadTimer() {
        guard let started = readResumedAt else { return }
        readAccumulatedMs = min(45_000, readAccumulatedMs + max(0, Date().timeIntervalSince(started) * 1_000))
        readResumedAt = nil
    }
    private func beginRead(for id: String) {
        finishRead()
        guard !id.isEmpty, !current.mine else { return }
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
    @ViewBuilder private var basketButton: some View {
        if store.inBasket(current) {
            Button { closeListing(); onOrder?() } label: { Label(onOrder == nil ? "In basket" : "View basket", systemImage: "basket.fill").lineLimit(1).minimumScaleFactor(0.8).frame(maxWidth: .infinity) }
                .buttonStyle(.bordered).controlSize(.large).disabled(onOrder == nil).accessibilityIdentifier("viewBasket")
        } else {
            Button { store.addToBasket(current) } label: { Label("Add to basket", systemImage: "basket.fill").lineLimit(1).minimumScaleFactor(0.8).frame(maxWidth: .infinity) }
                .buttonStyle(.bordered).controlSize(.large).disabled(store.busy).accessibilityIdentifier("addToBasket")
        }
    }
    var body: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 23) {
                    #if os(macOS)
                    HStack(spacing: 12) { MarketPageBackButton(action: onDesktopBack); desktopSearch }
                    #endif
                    if current.externalOrder == nil { Group {
                        if let raw = current.imageUrl, let url = URL(string: raw) { AsyncImage(url: url) { phase in if let image = phase.image { image.resizable().scaledToFill() } else { ListingPlaceholder(category: current.category) } } }
                        else { ListingPlaceholder(category: current.category) }
                    }.frame(height: 285).clipped().clipShape(RoundedRectangle(cornerRadius: 28)) }
                    HStack { Text(current.isBitcoinOffer ? (current.side == "request" ? "BUYING BITCOIN" : "SELLING BITCOIN") : (current.side == "request" ? "BUYING" : current.category.uppercased())).font(.system(size: 10, weight: .bold)).tracking(1.5).foregroundStyle(MarketTheme.green); Spacer(); Text(current.delivery == "queued" ? "Waiting to send" : current.delivery == "failed" ? "Not sent" : "").font(.caption).foregroundStyle(MarketTheme.muted) }
                    MarketTranslation(fields: [AttributedString(current.title), formattedDescription]) { fields in
                        VStack(alignment: .leading, spacing: 23) {
                            Text(fields[0]).font(.system(size: 32, weight: .medium)).tracking(-0.7).foregroundStyle(MarketTheme.ink)
                            HStack { Text(current.formattedPrice).font(.system(size: 28, weight: .semibold)); Spacer(); Label(current.placeLabel, systemImage: "mappin.circle.fill").font(.system(size: 13)).foregroundStyle(MarketTheme.muted) }.foregroundStyle(MarketTheme.ink)
                            if let variations = activeVariations {
                                ListingVariationsView(variations: variations, current: current, onSelect: selectVariation)
                            }
                            if !store.demo && current.offersOrderEscrow {
                                Button { checkout = .escrow } label: { Label("Buy with escrow", systemImage: "lock.shield.fill") }
                                    .buttonStyle(.bordered).disabled(store.busy || !store.snapshot.messagingReady).accessibilityIdentifier("buyWithEscrow")
                            }
                            if let terms = current.escrow?.bitcoinTerms { Text(terms).font(.subheadline).foregroundStyle(MarketTheme.muted) }
                            TimelineView(.periodic(from: expiryClockStart, by: 60)) { context in
                                Text(NativeListingExpiry.detail(deadline: current.expiresAt, now: Int64(context.date.timeIntervalSince1970))).font(.system(size: 13)).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("listingExpiryDetail")
                            }
                            if let quote = current.externalOrder { Text(quote.platform).font(.subheadline).foregroundStyle(MarketTheme.muted) }
                            else { Button { authorProfile = true } label: {
                                UserRow(person: store.snapshot.people[current.author] ?? .unnamed(current.author))
                            }.accessibilityIdentifier("listingAuthor") }
                            Rectangle().fill(MarketTheme.line).frame(height: 1)
                            Text(fields[1]).font(.system(size: 16)).lineSpacing(6).foregroundStyle(MarketTheme.ink.opacity(0.90)).textSelection(.enabled)
                        }
                    }
                    if current.externalOrder == nil { ReviewsView(target: current.reviewAddress, product: true) }
                    if let relevance = current.relevance { Label(relevance.reason, systemImage: "sparkles").font(.system(size: 13)).foregroundStyle(MarketTheme.green).padding(15).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.mint.opacity(0.4), in: RoundedRectangle(cornerRadius: 16)) }
                    MarketInlineError()
                    if store.snapshot.settings.escrowUi && current.escrow != nil && (current.isBitcoinOffer || current.side == "request") && !current.mine && !store.demo {
                        Button { showEscrow = true } label: { Label("Arrange escrow", systemImage:"lock.shield.fill") }
                            .disabled(!store.snapshot.messagingReady)
                    }
                    if let quote = current.externalOrder {
                        Button("Copy link") { MarketPlatform.copyToClipboard(quote.link) }
                    } else if current.mine {
                        Button { store.command(["type": "close", "id": current.id]) { if $0 { closeListing() } } } label: { Text("Mark as unavailable") }.buttonStyle(PrimaryButton())
                    } else if current.side == "offer" && !current.isBitcoinOffer {
                        // Buy is pinned at the bottom with the price (below), as on Android and shop apps.
                        if store.demo { Text("Ordering is unavailable in preview mode.").font(.system(size: 12)).foregroundStyle(MarketTheme.muted) }
                    } else {
                        Button {
                            store.command(["type": "contact", "author": current.author, "listing_id": current.id]) { success in
                                if success { closeListing(); onContact?() }
                            }
                        } label: {
                            Label("Private enquiry", systemImage: "bubble.left.fill")
                        }.buttonStyle(PrimaryButton()).disabled(store.demo || store.busy || !store.snapshot.messagingReady).accessibilityIdentifier("privateEnquiry")
                        Text(store.demo ? "Private enquiries are unavailable in preview mode." : "Your conversation stays private.").font(.system(size: 12)).foregroundStyle(MarketTheme.muted).multilineTextAlignment(.center).frame(maxWidth: .infinity)
                        Button("Connect with an invitation instead") { invitation = true }.font(.system(size: 12)).frame(maxWidth: .infinity)
                    }
                    if !store.demo && !current.mine && current.externalOrder == nil && current.side == "offer" {
                        MerchantNoticeButton(listingID: current.id)
                            .id([current.id, store.snapshot.publicKey])
                    }
                }.padding(23)
            }.background(MarketTheme.paper)
                .safeAreaInset(edge: .bottom) {
                    if current.externalOrder == nil && !current.mine && current.side == "offer" && !current.isBitcoinOffer {
                        HStack(spacing: 16) {
                            // With a basket button the bar keeps both actions and the page shows the price.
                            if !store.demo && !current.price.isEmpty && !current.isTransportService { basketButton }
                            else { Text(current.formattedPrice).font(.system(size: 20, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.7) }
                            Button { checkout = .direct } label: { Label(NativeTransportType.classify(current.tags ?? [])?.requestLabel ?? "Buy", systemImage: NativeTransportType.classify(current.tags ?? []) == nil ? "bag.fill" : "car.fill").frame(maxWidth: .infinity) }
                                .buttonStyle(PrimaryButton()).disabled(store.demo || store.busy || !store.snapshot.messagingReady).accessibilityIdentifier("buyListing")
                        }.padding(.horizontal, 23).padding(.vertical, 12).background(.bar)
                    }
                }
                #if os(macOS)
                .navigationBarBackButtonHidden(true)
                #endif
                .onChange(of: quoteAvailable) { available in if !available { closeListing() } }
                .onAppear {
                    beginRead(for: current.id)
                    if current.variationGroupID != nil { store.loadVariations(current.id) }
                }
                .onChange(of: listing.id) { nextID in
                    selectedVariation = nil
                    if listing.variationGroupID != nil {
                        store.loadVariations(nextID)
                    } else if let groupID = store.snapshot.listingVariations?.groupId {
                        store.closeVariations(groupID)
                    }
                }
                .onChange(of: current.id) { nextID in if nextID != readListingID { beginRead(for: nextID) } }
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
                .marketPage(isPresented: $showEscrow) { MarketplaceEscrowView(listingID:current.id).marketSheetScope() }
                .marketPage(isPresented: $authorProfile) { AuthorProfileView(author: current.author).marketSheetScope() }.navigationTitle("Listing").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton { closeListing() } }; ToolbarItem(placement: .confirmationAction) { Button { store.save(current) } label: { Image(systemName: current.saved ? "heart.fill" : "heart") }.accessibilityLabel("Save listing") } }
                .marketPage(isPresented: $invitation) { InvitationView().marketSheetScope() }
                .marketPage(item: $checkout, onDismiss: { if orderRequested { closeListing(); onOrder?() } }) { choice in OrderReviewView(listing: current, preferEscrow: choice == .escrow) { orderRequested = true }.marketSheetScope() }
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
                .font(.system(size: 13, weight: selected ? .semibold : .medium))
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
                            .font(.system(size: 13, weight: .semibold))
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
                        .font(.system(size: 13, weight: .semibold))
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

struct NewListingView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @State private var side = "offer"
    @State private var title = ""
    @State private var description = ""
    @State private var price = ""
    @State private var currency = "EUR"
    @State private var location = ""
    /// A point chosen on the map as [longitude, latitude]; published as district-level cells.
    @State private var mapPoint: [Double]?
    @State private var category = "Other"
    @State private var imageURL = ""
    @State private var uploading = false
    @State private var expiry: NativeListingExpiry = .quarter // Listings expire after 3 months unless chosen otherwise.
    @State private var transport: NativeTransportType? = nil
    @State private var serviceAreas: MarketServiceAreas?
    @State private var chooseServiceAreas = false
    @State private var reviewPublish = false
    @State private var offerEscrow = false
    @State private var bitcoinTrade = false
    @State private var bitcoinAmount = ""
    @State private var fiatMethod = "bank_transfer"
    private var escrowEnabled: Bool { offerEscrow && store.snapshot.settings.escrowUi }
    private var validBitcoin: Bool {
        !escrowEnabled || !bitcoinTrade || ((UInt64(bitcoinAmount) ?? 0) > 0 && currency != "BTC" && expiry != .never && (Decimal(string: price) ?? 0) > 0)
    }
    let providerService: Bool
    private var advertisingProvider: Bool { providerService && side == "offer" && store.snapshot.settings.escrowUi }
    init(providerService: Bool = false, transport: NativeTransportType? = nil, area: String = "", serviceAreas: MarketServiceAreas? = nil) {
        self.providerService = providerService
        _serviceAreas = State(initialValue: serviceAreas)
        _transport = State(initialValue: transport)
        _location = State(initialValue: area)
        _category = State(initialValue: providerService ? "Services" : transport == nil ? "Other" : "Transport")
        _title = State(initialValue: providerService ? "Escrow services" : transport?.serviceTitle ?? "")
    }
    @FocusState private var entryFocused: Bool
    /// The same set as web and Android; the core stores each as its lowercase tag.
    private let categories = ["Food", "Home", "Clothing", "Electronics", "Services", "Transport", "Work", "Other"]
    var body: some View {
        #if os(macOS)
        // Keep both steps in the same desktop navigation destination.
        if reviewPublish { publicationReview } else { editor }
        #else
        editor
        #endif
    }
    private var editor: some View {
        MarketNavigationContainer {
            Form {
                Section {
                    Picker("Listing type", selection: $side) { Text("Selling").tag("offer"); Text("Buying").tag("request") }.pickerStyle(.segmented).accessibilityIdentifier("listingSide")
                    TextField("Title", text: $title, prompt: Text("Title").foregroundColor(MarketTheme.muted)).labelsHidden().focused($entryFocused).accessibilityIdentifier("listingTitle")
                    TextField("Description", text: $description, prompt: Text("Description").foregroundColor(MarketTheme.muted), axis: .vertical).labelsHidden().lineLimit(4...8).accessibilityIdentifier("listingDescription")
                    Picker("Category", selection: $category) { ForEach(categories, id: \.self) { Text($0) } }
                    if category == "Transport" {
                        Picker("Service type", selection: $transport) {
                            Text("Other transport").tag(Optional<NativeTransportType>.none)
                            ForEach(NativeTransportType.allCases) { Text($0.label).tag(Optional($0)) }
                        }.accessibilityIdentifier("listingTransportType")
                    }
                }
                if store.snapshot.settings.escrowUi {
                    Section("Trade options") {
                        Toggle(side == "offer" ? "Allow buyers to propose escrow" : "Allow sellers to propose escrow", isOn: $offerEscrow)
                        if offerEscrow {
                            Text("The other trader can suggest a provider. You and the provider decide whether to accept each invitation.").font(.footnote).foregroundStyle(MarketTheme.muted)
                            Picker("Trade", selection: $bitcoinTrade) { Text("Goods or services").tag(false); Text("Bitcoin for fiat").tag(true) }
                            if bitcoinTrade {
                                TextField("Bitcoin amount in sats", text: $bitcoinAmount)
                                Picker("Fiat payment method", selection: $fiatMethod) { Text("Bank transfer").tag("bank_transfer"); Text("Cash in person").tag("cash") }
                                Text("Enter the total fiat price and an expiry below.").font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    }.onChange(of: bitcoinTrade) { value in if value && expiry == .never { expiry = .week } }
                }
                Section("Details") {
                    HStack { TextField("Price or budget", text: $price, prompt: Text("Price or budget").foregroundColor(MarketTheme.muted)).labelsHidden().marketDecimalKeyboard().accessibilityIdentifier("listingPrice"); Picker("Currency", selection: $currency) { Text("EUR").tag("EUR"); Text("USD").tag("USD"); Text("GBP").tag("GBP"); Text("BTC").tag("BTC") }.labelsHidden().frame(width: 90) }
                    Picker("Expires in", selection: $expiry) { ForEach(NativeListingExpiry.presets, id: \.self) { Text($0.label).tag($0) } }.accessibilityIdentifier("listingExpiry")
                    TextField(transport == nil ? "Location" : "Pickup area", text: $location, prompt: Text(transport == nil ? "Location, e.g. Lisbon, Portugal" : "Pickup area").foregroundColor(MarketTheme.muted)).labelsHidden().accessibilityIdentifier("listingLocation")
                    PlaceSearchButton(value: MarketDeliveryPlace(label: location, address: location, coordinates: mapPoint)) { place in
                        // Only a place name becomes public words; a typed address or the point never does.
                        let name = place.label.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !name.isEmpty && name != "Meeting point" { location = name }
                        mapPoint = MarketShipment.validCoordinates(place.coordinates) ? place.coordinates : nil
                    }
                    if mapPoint != nil {
                        HStack { Label("People see an area about 20–40 km across", systemImage: "mappin.circle.fill").font(.footnote).foregroundStyle(MarketTheme.muted); Spacer(); Button("Remove") { mapPoint = nil }.font(.footnote) }
                    }
                    if transport != nil && category == "Transport" {
                        Button { chooseServiceAreas = true } label: { Label(serviceAreas == nil ? "Choose pickup and destination areas" : "Edit service areas", systemImage: "map.fill") }.disabled(store.demo).accessibilityIdentifier("transportServiceAreas")
                        Text("Search a place, drop a pin, and choose your range. Boundaries become public only when you publish.").font(.footnote).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                    }
                    TextField("Photo link · optional", text: $imageURL, prompt: Text("Photo link · optional").foregroundColor(MarketTheme.muted)).labelsHidden().marketNoAutocapitalization().autocorrectionDisabled().marketURLKeyboard()
                    ListingUploadButton(uploading: $uploading) { upload in
                        if upload.isImage { imageURL = upload.url }
                        else { let name = upload.name.replacingOccurrences(of: "[", with: "").replacingOccurrences(of: "]", with: ""); description += (description.isEmpty ? "" : "\n\n") + "[\(name)](\(upload.url))\n\(upload.fileLink)" }
                    }
                }
                Section {
                    if store.demo { Label("Preview mode: publishing is turned off.", systemImage: "eye").font(.system(size: 13)).foregroundStyle(MarketTheme.muted) }
                    else if !store.snapshot.canSign { Text("Sign in with your signer or secret key to publish listings.").font(.system(size: 13)).foregroundStyle(MarketTheme.muted) }
                    else { Text("Your listing will be public, and people can contact you privately.").font(.system(size: 13)).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true) }
                    if !store.demo && store.snapshot.canSign && store.snapshot.people[store.snapshot.publicKey]?.connection.followDistance == nil {
                        // Feeds only show followed accounts, so tell a new poster how people will find them.
                        Text("People see listings from accounts followed in their network. Until someone follows you, share your listing link with the people you want to reach.").font(.system(size: 13)).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                    }
                    MarketInlineError()
                    Button { reviewPublish = true } label: { HStack { Spacer(); Text("Review listing").fontWeight(.semibold); Spacer() }.padding(.vertical, 8) }
                        .disabled(!validBitcoin || store.demo || store.busy || uploading || !store.snapshot.canSign || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || category == "Transport" && transport != nil && serviceAreas == nil).accessibilityIdentifier("publishListing")
                }
            }.formStyle(.grouped).scrollContentBackground(.hidden).background(MarketTheme.paper).marketKeyboardDismissal().navigationTitle("New listing").marketInlineTitle()
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { dismiss() } }
                    #if !os(macOS)
                    ToolbarItemGroup(placement: .keyboard) { Spacer(); Button("Done") { entryFocused = false }.accessibilityIdentifier("dismissKeyboard") }
                    #endif
                }
            .marketPage(isPresented: $chooseServiceAreas) { ServiceAreaEditor(areas: $serviceAreas).marketSheetScope() }
            #if !os(macOS)
            .marketPage(isPresented: $reviewPublish) { publicationReview.marketListingEditorSheetScope() }
            #endif
        }
    }
    private var publicationReview: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Text(title).font(.title2.weight(.semibold))
                    reviewDetail("Listing", (side == "offer" ? "Selling" : "Buying") + (escrowEnabled && bitcoinTrade ? " bitcoin" : ""))
                    reviewDetail("Description", description.isEmpty ? "No description" : description)
                    reviewDetail(escrowEnabled && bitcoinTrade ? "Total fiat price" : (side == "offer" ? "Price" : "Budget"), price.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Negotiable" : price + " " + currency)
                    if escrowEnabled {
                        reviewDetail("Payment protection", bitcoinTrade ? "Escrow · " + bitcoinAmount + " sats · " + (fiatMethod == "cash" ? "Cash in person" : "Bank transfer") : "Escrow offered")
                    }
                    if advertisingProvider { reviewDetail("Escrow directory", "People can find you and privately invite you to a job.") }
                    reviewDetail("Category", category)
                    if category == "Transport" { reviewDetail("Service type", transport?.label ?? "Other transport") }
                    reviewDetail("Location", location.isEmpty ? "Not specified" : location)
                    reviewDetail("Expires in", expiry.label)
                    if category == "Transport", transport != nil { reviewDetail("Service areas", serviceAreas == nil ? "Not selected" : "Pickup and destination areas selected") }
                    if !imageURL.isEmpty { Label("Photo included", systemImage: "photo") }
                    Text("Your listing will be public. Conversations stay private.").font(.callout).foregroundStyle(MarketTheme.muted)
                    MarketInlineError()
                    Button("Publish listing") { publish() }.buttonStyle(PrimaryButton())
                        .disabled(!validBitcoin || store.demo || store.busy || uploading || !store.snapshot.canSign)
                        .accessibilityIdentifier("confirmPublishListing")
                }.padding(24).frame(maxWidth: 600, alignment: .leading).frame(maxWidth: .infinity)
            }.background(MarketTheme.paper).navigationTitle("Review listing").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Keep editing") { reviewPublish = false } } }
        }
    }
    private func reviewDetail(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label).font(.caption).foregroundStyle(MarketTheme.muted)
            Text(value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
    private func publish() {
        var draft: [String: Any] = ["title": title, "description": description, "side": side, "price": price, "currency": currency, "location": location, "coordinates": mapPoint.map { $0 as Any } ?? NSNull(), "category": category, "tags": category == "Transport" ? (transport?.tags ?? []) : [], "image_url": imageURL.isEmpty ? NSNull() : imageURL as Any]
        if advertisingProvider { draft["tags"] = (draft["tags"] as? [String] ?? []) + ["escrow-provider"] }
        if category == "Transport", let serviceAreas, let data = try? JSONEncoder().encode(serviceAreas), let geometry = try? JSONSerialization.jsonObject(with: data) { draft["service_areas"] = geometry }
        if escrowEnabled {
            if bitcoinTrade, let sats = UInt64(bitcoinAmount) { draft["escrow"] = ["trade":"bitcoin_fiat", "sats":sats, "method":fiatMethod] as [String:Any] }
            else if !bitcoinTrade { draft["escrow"] = ["trade":"goods"] }
            else { return }
        }
        store.command(["type": "publish", "draft": draft], publishExpiry: expiry) { if $0 { dismiss() } }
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

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if status == "available" || status == "no-inbox" {
                Button("Notify seller anonymously") { requested = true }
                    .disabled(requested || status == "no-inbox").accessibilityIdentifier("merchantNotice")
                Text(status == "no-inbox" ? "This seller hasn’t published an inbox for anonymous notices." : "Sends “Someone wants to buy from you on market.iris.to. Open Iris Market to set up private messaging.”")
            } else if status == "queued" {
                Text("Anonymous notice queued.")
            } else if status == "sent" {
                Text("Notice accepted by the seller’s inbox relay.")
            }
            if problem { Text("Could not save the notice. Try again.") }
        }
        .font(.footnote)
        .task(id: requested) {
            do {
                if requested { problem = false }
                status = try await store.merchantNotice(listingID: listingID, send: requested)
                while status == "queued" {
                    try await Task.sleep(for: .seconds(2))
                    status = try await store.merchantNotice(listingID: listingID, send: false)
                }
            } catch {
                if requested && !Task.isCancelled { requested = false; problem = true }
            }
        }
    }
}
