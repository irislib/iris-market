import SwiftUI

/// What someone wrote for a listing and has not published yet. It is kept while the app is open, so closing the
/// form to look something up loses nothing.
private struct KeptListing {
    var side: String, title: String, description: String, price: String, currency: String, location: String
    var mapPoint: [Double]?, category: String, imageURL: String, files: [ListingDraftFile], expiry: NativeListingExpiry
    var transport: NativeTransportType?, serviceAreas: MarketServiceAreas?, offerEscrow: Bool?
    var bitcoinTrade: Bool, bitcoinAmount: String, fiatMethod: String
    var deliveryCost = ""
    @MainActor static var all: [String: KeptListing] = [:]
}

enum ListingDraftCache {
    @MainActor static func clear() { KeptListing.all.removeAll() }
}

struct NewListingView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @State private var side = "offer"
    @State private var title = ""
    @State private var description = ""
    @State private var price = ""
    @State private var currency = ""
    /// Empty leaves it to messages with the buyer, 0 is free.
    @State private var deliveryCost = ""
    static let currencies = ["EUR", "USD", "GBP", "SATS", "BTC"]
    @State private var location = ""
    /// A point chosen on the map as [longitude, latitude]; published as district-level cells.
    @State private var mapPoint: [Double]?
    @State private var category = "Other"
    @State private var imageURL = ""
    @State private var files: [ListingDraftFile] = []
    @State private var filesPreparing = false
    /// What is happening while the photos go up and the listing is published.
    @State private var progress: String?
    @State private var problem: String?
    @State private var publishTask: Task<Void, Never>?
    @State private var moreOptions = false
    private var publishing: Bool { progress != nil }
    @State private var expiry: NativeListingExpiry = .quarter // Listings expire after 3 months unless chosen otherwise.
    @State private var transport: NativeTransportType? = nil
    @State private var serviceAreas: MarketServiceAreas?
    @State private var chooseServiceAreas = false
    @State private var reviewPublish = false
    /// Buyers trust protected listings more, so new ones offer it once a provider is suggested.
    @State private var offerEscrow: Bool?
    @State private var bitcoinTrade = false
    @State private var bitcoinAmount = ""
    @State private var fiatMethod = "bank_transfer"
    /// The person sees their earlier words again and can start over instead.
    @State private var resumed = false
    @State private var opened = false
    @State private var finished = false
    /// What protected payment means for whoever posts this.
    static func protection(_ on: Bool, side: String, transport: Bool) -> String {
        if !on { return "Money stays locked until the buyer has the order." }
        if side != "offer" { return "You lock the money first. The seller gets it when you have your order." }
        return transport ? "The customer’s money is locked before you start. You approve each job. Someone who books you to deliver an order they sold pays you directly, so you can ask for the money first."
            : "The buyer’s money is locked before you hand anything over. You approve each order."
    }
    private var escrowEnabled: Bool { (offerEscrow ?? (store.snapshot.escrowDefault != nil)) && store.snapshot.settings.escrowUi && !providerService }
    private var validBitcoin: Bool {
        !escrowEnabled || !bitcoinTrade || ((UInt64(bitcoinAmount) ?? 0) > 0 && currency != "BTC" && expiry != .never && (Decimal(string: price.replacingOccurrences(of: ",", with: ".")) ?? 0) > 0)
    }
    let providerService: Bool
    /// Opens the live listing, so its seller can look at it and share it.
    private let published: Binding<MarketListing?>
    /// Opened to offer deliveries, rides or escrow, so what is being offered is already known.
    private var knownService: Bool { transportService || providerService }
    private let transportService: Bool
    /// Something a buyer may want brought to them.
    private var delivers: Bool { side == "offer" && !(bitcoinTrade && escrowEnabled) && !knownService && !["Services", "Work", "Transport"].contains(category) }
    private var servesArea: Bool { transport != nil && category == "Transport" }
    private var advertisingProvider: Bool { providerService && side == "offer" && store.snapshot.settings.escrowUi }
    init(providerService: Bool = false, transport: NativeTransportType? = nil, published: Binding<MarketListing?>) {
        self.published = published
        self.providerService = providerService
        transportService = transport != nil
        _transport = State(initialValue: transport)
        _category = State(initialValue: providerService ? "Services" : transport == nil ? "Other" : "Transport")
        _title = State(initialValue: providerService ? "Escrow services" : transport?.serviceTitle ?? "")
    }
    private var descriptionPrompt: String {
        if providerService { return "How you settle disputes, how fast you answer and what you charge" }
        if side != "offer" { return "What you need, and anything a seller should know" }
        return servesArea ? "When you’re available, what you can take and how you charge" : "Condition, size and anything a buyer should know"
    }
    private var readablePrices: Bool { NativeMoney.readable(price) && (!delivers || NativeMoney.readable(deliveryCost)) }
    private var priceHint: some View { Text("Write the price like 1200 or 18.50").font(.footnote).foregroundStyle(.red).accessibilityIdentifier("priceHint") }
    private enum Entry { case title, price }
    @FocusState private var entry: Entry?
    /// The same set as web and Android; the core stores each as its lowercase tag.
    private let categories = ["Food", "Home", "Clothing", "Electronics", "Services", "Transport", "Work", "Other"]
    var body: some View {
        Group {
            #if os(macOS)
            // Keep the form and its preview in the same desktop navigation destination.
            if reviewPublish { publicationReview } else { editor }
            #else
            editor
            #endif
        }.onAppear { resume() }.onDisappear { keep() }
    }
    private var draftKey: String { store.snapshot.publicKey + (providerService ? "|escrow" : transportService ? "|transport" : "") }
    private var written: Bool {
        !(description + price + deliveryCost + location + imageURL).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty || serviceAreas != nil || mapPoint != nil || (!knownService && !title.isEmpty)
    }
    private func keep() {
        KeptListing.all[draftKey] = finished || !written ? nil : KeptListing(side: side, title: title, description: description, price: price, currency: currency, location: location, mapPoint: mapPoint, category: category, imageURL: imageURL, files: files, expiry: expiry, transport: transport, serviceAreas: serviceAreas, offerEscrow: offerEscrow, bitcoinTrade: bitcoinTrade, bitcoinAmount: bitcoinAmount, fiatMethod: fiatMethod, deliveryCost: deliveryCost)
    }
    private func resume() {
        guard !opened else { return }
        opened = true
        guard let kept = KeptListing.all[draftKey] else { return }
        fill(kept); resumed = true
    }
    private func fill(_ kept: KeptListing) {
        side = kept.side; title = kept.title; description = kept.description; price = kept.price; currency = kept.currency; location = kept.location
        mapPoint = kept.mapPoint; category = kept.category; imageURL = kept.imageURL; files = kept.files; expiry = kept.expiry
        transport = kept.transport; serviceAreas = kept.serviceAreas; offerEscrow = kept.offerEscrow
        bitcoinTrade = kept.bitcoinTrade; bitcoinAmount = kept.bitcoinAmount; fiatMethod = kept.fiatMethod; deliveryCost = kept.deliveryCost
    }
    private func startOver() {
        fill(KeptListing(side: "offer", title: providerService ? "Escrow services" : transportService ? transport?.serviceTitle ?? "" : "", description: "", price: "", currency: currency, location: "", mapPoint: nil, category: providerService ? "Services" : transportService ? "Transport" : "Other", imageURL: "", files: [], expiry: .quarter, transport: transportService ? transport : nil, serviceAreas: nil, offerEscrow: nil, bitcoinTrade: false, bitcoinAmount: "", fiatMethod: "bank_transfer"))
        KeptListing.all[draftKey] = nil; resumed = false
    }
    private var editor: some View {
        MarketNavigationContainer {
            ScrollViewReader { scroll in
            Form {
                if resumed {
                    Section { HStack { Text("We kept what you wrote."); Spacer(); Button("Start over") { startOver() }.accessibilityIdentifier("listingStartOver") } }
                }
                Section {
                    if !knownService { Picker("Listing type", selection: $side) { Text("Selling").tag("offer"); Text("Buying").tag("request") }.pickerStyle(.segmented).accessibilityIdentifier("listingSide") }
                    ListingPhotosField(files: $files, preparing: $filesPreparing, onHome: side == "offer" && !knownService)
                }.listRowSeparator(.hidden)
                Section {
                    TextField("Title", text: $title, prompt: Text("Title").foregroundColor(MarketTheme.muted)).labelsHidden().focused($entry, equals: .title).submitLabel(.next).onSubmit { entry = .price }.accessibilityIdentifier("listingTitle")
                    HStack {
                        TextField("Price or budget", text: $price, prompt: Text(side == "offer" ? "Price · optional" : "Budget · optional").foregroundColor(MarketTheme.muted)).labelsHidden().marketDecimalKeyboard().focused($entry, equals: .price).accessibilityIdentifier("listingPrice")
                        Picker("Currency", selection: $currency) { ForEach(Self.currencies, id: \.self) { Text($0).tag($0) } }.labelsHidden().frame(width: 96)
                    }.id("price")
                    if !NativeMoney.readable(price) { priceHint }
                    TextField("Description", text: $description, prompt: Text(descriptionPrompt).foregroundColor(MarketTheme.muted), axis: .vertical).labelsHidden().lineLimit(4...8).accessibilityIdentifier("listingDescription")
                }
                // Escrow works from anywhere, so it asks for no place.
                if !providerService {
                    Section {
                        if !knownService { Picker("Category", selection: $category) { ForEach(categories, id: \.self) { Text($0) } } }
                        if category == "Transport" {
                            Picker("Service type", selection: $transport) {
                                Text("Other transport").tag(Optional<NativeTransportType>.none)
                                ForEach(NativeTransportType.allCases) { Text($0.label).tag(Optional($0)) }
                            }.accessibilityIdentifier("listingTransportType")
                                // The name follows the choice until somebody writes their own.
                                .onChange(of: transport) { now in if let now, title.isEmpty || NativeTransportType.allCases.contains(where: { $0.serviceTitle == title }) { title = now.serviceTitle } }
                        }
                        TextField(transport == nil ? "Location" : "Pickup area", text: $location, prompt: Text(transport == nil ? "Location, e.g. Lisbon, Portugal" : "City or area people see").foregroundColor(MarketTheme.muted)).labelsHidden().accessibilityIdentifier("listingLocation")
                        if !servesArea { PlaceSearchButton(value: MarketDeliveryPlace(label: location, address: location, coordinates: mapPoint)) { place in
                            // Only a place name becomes public words; a typed address or the point never does.
                            let name = place.label.trimmingCharacters(in: .whitespacesAndNewlines)
                            if !name.isEmpty && name != "Meeting point" { location = name }
                            mapPoint = MarketShipment.validCoordinates(place.coordinates) ? place.coordinates : nil
                        } }
                        if mapPoint != nil {
                            HStack { Label("People see an area about 20–40 km across", systemImage: "mappin.circle.fill").font(.footnote).foregroundStyle(MarketTheme.muted); Spacer(); Button("Remove") { mapPoint = nil }.font(.footnote) }
                        }
                        if servesArea {
                            Button { chooseServiceAreas = true } label: { Label(serviceAreas == nil ? "Choose where you pick up and deliver" : "Edit service areas", systemImage: "map.fill") }.disabled(store.demo).accessibilityIdentifier("transportServiceAreas")
                            Text("Search a place, drop a pin, and choose your range. Boundaries become public only when you publish.").font(.footnote).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                if delivers {
                    Section {
                        TextField("Delivery cost", text: $deliveryCost, prompt: Text("Delivery cost · optional").foregroundColor(MarketTheme.muted)).labelsHidden().marketDecimalKeyboard().accessibilityIdentifier("listingDeliveryCost")
                        if !NativeMoney.readable(deliveryCost) { priceHint }
                    } footer: {
                        Text(deliveryCost.isEmpty ? "Leave it empty to agree on it with each buyer. 0 is free." : "In \(currency == "SATS" ? "sats" : currency), for the whole order. It is added to the total.")
                    }
                }
                if store.snapshot.settings.escrowUi && !providerService {
                    Section {
                        Toggle("Offer protected payment", isOn: Binding(get: { escrowEnabled }, set: { offerEscrow = $0 })).accessibilityIdentifier("offerProtectedPayment")
                        if bitcoinTrade && escrowEnabled { bitcoinFields }
                    } footer: {
                        Text(Self.protection(escrowEnabled, side: side, transport: servesArea))
                    }
                }
                Section {
                    DisclosureGroup(isExpanded: $moreOptions) {
                        Picker("Expires in", selection: $expiry) { ForEach(NativeListingExpiry.presets, id: \.self) { Text($0.label).tag($0) } }.accessibilityIdentifier("listingExpiry")
                        TextField("Photo link", text: $imageURL, prompt: Text("Photo link").foregroundColor(MarketTheme.muted)).labelsHidden().marketNoAutocapitalization().autocorrectionDisabled().marketURLKeyboard()
                        if escrowEnabled { Toggle("Trade bitcoin for money", isOn: $bitcoinTrade) }
                    } label: { Text("More options").accessibilityIdentifier("listingMoreOptions") }
                }.onChange(of: bitcoinTrade) { value in if value && expiry == .never { expiry = .week } }
                Section {
                    if store.demo { Label("Preview mode: publishing is turned off.", systemImage: "eye.fill").marketFont(size: 13).foregroundStyle(MarketTheme.muted) }
                    else if !store.snapshot.canSign { Text("Sign in with your backup key or a signer app to publish listings.").marketFont(size: 13).foregroundStyle(MarketTheme.muted) }
                    VStack(alignment: .leading, spacing: 14) { publishListing("publishListing", inset: 16) }
                    Button("Preview") { problem = nil; reviewPublish = true }.buttonStyle(.borderless).frame(maxWidth: .infinity)
                        .disabled(!complete || filesPreparing || publishing).accessibilityIdentifier("reviewListing")
                    if missingArea { Text("Say where you work first: a city, or an area on the map.").font(.footnote).foregroundStyle(MarketTheme.muted).frame(maxWidth: .infinity) }
                }.listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
            }.formStyle(.grouped).disabled(publishing).interactiveDismissDisabled(publishing).scrollContentBackground(.hidden).background(MarketTheme.paper).marketKeyboardDismissal().navigationTitle(knownService ? "Your service" : "New listing").marketInlineTitle()
                .onAppear { if currency.isEmpty { let own = store.snapshot.settings.currency.uppercased(); currency = Self.currencies.contains(own) ? own : "EUR" } }
                // The keyboard’s own button must not cover the currency.
                .onChange(of: entry) { field in if field == .price { Task { try? await Task.sleep(nanoseconds: 350_000_000); withAnimation { scroll.scrollTo("price", anchor: .center) } } } }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { publishTask?.cancel(); dismiss() } }
                    #if !os(macOS)
                    // Return goes on from the title to the price, so nothing covers the price then.
                    ToolbarItemGroup(placement: .keyboard) { if entry != .title { Spacer(); Button("Done") { entry = nil; UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil) }.accessibilityIdentifier("dismissKeyboard") } }
                    #endif
                }
            }
            .marketPage(isPresented: $chooseServiceAreas) { ServiceAreaEditor(areas: $serviceAreas, place: $location).marketSheetScope() }
            #if !os(macOS)
            .marketPage(isPresented: $reviewPublish) { publicationReview.marketListingEditorSheetScope() }
            #endif
        }
    }
    @ViewBuilder private var bitcoinFields: some View {
        TextField("Bitcoin amount in sats", text: $bitcoinAmount)
        Picker("Fiat payment method", selection: $fiatMethod) { Text("Bank transfer").tag("bank_transfer"); Text("Cash in person").tag("cash") }
        Text("Enter the total price above and choose when the offer expires.").font(.footnote).foregroundStyle(MarketTheme.muted)
    }
    private var publicationReview: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    ListingDraftPhotos(files: files)
                    Text(title).font(.title2.weight(.semibold))
                    if !knownService { reviewDetail("Listing", (side == "offer" ? "Selling" : "Buying") + (escrowEnabled && bitcoinTrade ? " bitcoin" : "")) }
                    if !description.isEmpty { reviewDetail("Description", description) }
                    reviewDetail(escrowEnabled && bitcoinTrade ? "Total fiat price" : (side == "offer" ? "Price" : "Budget"), price.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Negotiable" : price + " " + (currency == "SATS" ? "sats" : currency))
                    let delivery = deliveryCost.trimmingCharacters(in: .whitespacesAndNewlines)
                    if delivers && !delivery.isEmpty { reviewDetail("Delivery", Decimal(string: delivery.replacingOccurrences(of: ",", with: ".")) == 0 ? "Free" : delivery + " " + (currency == "SATS" ? "sats" : currency)) }
                    if escrowEnabled {
                        reviewDetail("Payment protection", bitcoinTrade ? "Escrow · " + bitcoinAmount + " sats · " + (fiatMethod == "cash" ? "Cash in person" : "Bank transfer") : "Protected payment offered")
                    }
                    if advertisingProvider { reviewDetail("Escrow directory", "People can find you and privately invite you to a job.") }
                    if !knownService { reviewDetail("Category", category) }
                    if category == "Transport" { reviewDetail("Service type", transport?.label ?? "Other transport") }
                    if !location.isEmpty { reviewDetail("Location", location) }
                    reviewDetail("Expires in", expiry.label)
                    if category == "Transport", transport != nil { reviewDetail("Service areas", serviceAreas == nil ? "Not drawn on the map" : "Pickup and destination areas selected") }
                    if !imageURL.isEmpty { Label("Linked photo included", systemImage: "photo.fill") }
                    publishListing("confirmPublishListing")
                }.padding(24).frame(maxWidth: 600, alignment: .leading).frame(maxWidth: .infinity)
            }.background(MarketTheme.paper).navigationTitle("Preview").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Keep editing") { publishTask?.cancel(); progress = nil; reviewPublish = false } } }
        }
    }
    /// A named place is enough to be found. Boundaries on the map make it exact.
    private var missingArea: Bool { servesArea && serviceAreas == nil && location.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var complete: Bool { readablePrices && validBitcoin && !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !missingArea }
    /// Who will see the listing, what goes on while it is sent, and the one button that sends it.
    /// The words need the inset in the form, whose rounded corners would cut them off.
    @ViewBuilder private func publishListing(_ identifier: String, inset: CGFloat = 0) -> some View {
        Group {
            Text("Your listing and its photos will be public. Conversations stay private.").font(.footnote).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
            if !store.demo && store.snapshot.canSign && store.snapshot.people[store.snapshot.publicKey]?.connection.followDistance == nil {
                // Feeds only show followed accounts, so tell a new poster how people will find them.
                Text("People see listings from accounts followed in their network. Until someone follows you, share your listing link with the people you want to reach.").font(.footnote).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
            }
            if let problem { Text(problem).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
            MarketInlineError()
            if let progress { HStack(spacing: 10) { ProgressView(); Text(progress) }.font(.callout).accessibilityElement(children: .combine) }
        }.padding(.horizontal, inset)
        Button("Publish listing") { publish() }.buttonStyle(PrimaryButton(fullWidth: true))
            .disabled(!complete || filesPreparing || store.demo || store.busy || publishing || !store.snapshot.canSign)
            .accessibilityIdentifier(identifier)
    }
    private func reviewDetail(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label).font(.caption).foregroundStyle(MarketTheme.muted)
            Text(value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
    /// Nothing leaves this device before this: photos go up first, then the listing that shows them.
    private func publish() {
        guard !publishing else { return }
        problem = nil; progress = "Publishing…"
        let owner = store.snapshot.publicKey
        publishTask = Task {
            defer { progress = nil }
            do {
                for index in files.indices where files[index].upload == nil {
                    progress = files.count == 1 ? "Uploading…" : "Uploading \(index + 1) of \(files.count)…"
                    let done = try await store.uploadMedia(files[index].file, expectedOwner: owner)
                    try Task.checkCancellation()
                    guard files.indices.contains(index) else { return }
                    files[index].upload = done
                }
            } catch is CancellationError { return }
            catch { problem = "Your photos didn’t go through. Check your connection and try again, or publish without them. Your draft is still here."; return }
            send(files.compactMap(\.upload))
        }
    }
    private func send(_ uploads: [ListingMediaUpload]) {
        var text = description
        for upload in uploads where !upload.isImage {
            let name = upload.name.filter { !"[]".contains($0) }
            text += (text.isEmpty ? "" : "\n\n") + "[\(name)](\(upload.url))\n\(upload.fileLink)"
        }
        let photos = (imageURL.isEmpty ? [] : [imageURL]) + uploads.filter(\.isImage).map(\.url)
        var draft: [String: Any] = ["title": title, "description": text, "side": side, "price": price, "currency": currency, "delivery_cost": delivers ? deliveryCost : "", "location": location, "coordinates": mapPoint.map { $0 as Any } ?? NSNull(), "category": category, "tags": category == "Transport" ? (transport?.tags ?? []) : [], "image_url": photos.first.map { $0 as Any } ?? NSNull(), "photos": Array(photos.dropFirst())]
        if advertisingProvider { draft["tags"] = (draft["tags"] as? [String] ?? []) + ["escrow-provider"] }
        if category == "Transport", let serviceAreas, let data = try? JSONEncoder().encode(serviceAreas), let geometry = try? JSONSerialization.jsonObject(with: data) { draft["service_areas"] = geometry }
        if escrowEnabled {
            if bitcoinTrade, let sats = UInt64(bitcoinAmount) { draft["escrow"] = ["trade":"bitcoin_fiat", "sats":sats, "method":fiatMethod] as [String:Any] }
            else if !bitcoinTrade { draft["escrow"] = ["trade":"goods"] }
            else { return }
        }
        store.publish(draft, expiry: expiry) { done, live in
            guard done else { return }
            if let live { published.wrappedValue = live }
            finished = true; KeptListing.all[draftKey] = nil
            dismiss()
        }
    }
}
