import SwiftUI

struct CourierWorkspaceView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @State private var section: String
    @AppStorage("market.transport.type") private var typeValue = NativeTransportType.parcel.rawValue
    @State private var area = ""
    @State private var appliedArea = ""
    @FocusState private var areaFocused: Bool
    @State private var selected: MarketListing?
    @State private var order: TransportOrderSelection?
    @State private var compose = false
    @State private var published: MarketListing?
    @State private var toOrders = false
    @State private var liveID: String?
    @State private var previousFilter: (query: String, side: String, ai: Bool, network: Bool?)?
    /// Someone who came to offer a service and has none yet wants the form itself.
    @State private var opensForm: Bool
    init(section: String = "work") { _section = State(initialValue: section); _opensForm = State(initialValue: section == "service") }
    private var type: NativeTransportType { NativeTransportType(rawValue: typeValue) ?? .parcel }
    private var jobs: [MarketOrder] {
        store.snapshot.orders.filter { !$0.archived && $0.handlesDelivery(store.snapshot.publicKey) }
            .sorted { $0.isOpenJob == $1.isOpenJob ? $0.updatedAt > $1.updatedAt : $0.isOpenJob }
    }
    private var listings: [MarketListing] {
        let now = Int64(Date().timeIntervalSince1970)
        let service = section == "service", serviceType = type, owner = store.snapshot.publicKey
        return store.snapshot.listings.filter { listing in
            listing.status == "active" && (listing.expiresAt ?? .max) > now &&
            (service ? listing.side == "offer" && listing.author == owner : listing.side == "request" && listing.author != owner) &&
            (service ? listing.transportType != nil : serviceType.matches(listing.transportType) && (appliedArea.isEmpty || listing.location.localizedStandardContains(appliedArea)))
        }.sorted { $0.createdAt > $1.createdAt }
    }
    var body: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Picker("Transport workspace", selection: $section) {
                        Text("Find work").tag("work"); Text("My jobs").tag("jobs"); Text("My service").tag("service")
                    }.pickerStyle(.segmented).accessibilityIdentifier("transportSections")
                    if section == "jobs" {
                        let jobs = self.jobs
                        HStack { Label("\(jobs.lazy.filter { $0.isOpenJob }.count) active", systemImage: "car.fill"); Spacer(); Text("\(jobs.lazy.filter { $0.status == "delivered" }.count) completed") }.font(.subheadline).foregroundStyle(MarketTheme.muted)
                        if jobs.isEmpty { MarketEmptyState(symbol: "car.fill", title: "No jobs yet", description: "When someone books you, the job appears here. Offer your service, or look under Find work.") }
                        LazyVStack(alignment: .leading, spacing: 20) {
                            ForEach(jobs) { job in
                                // My own jobs say what to do next. For a stop on somebody else’s order, the address is what matters.
                                if job.seller == store.snapshot.publicKey { Button { order = TransportOrderSelection(id: job.id) } label: { OrderRow(order: job, person: store.snapshot.people[job.other(store.snapshot.publicKey)]?.displayName ?? "", mine: true) }.buttonStyle(.plain) } else { jobCard(job) }
                            }
                        }
                    } else {
                        if section == "service" {
                            Button { compose = true } label: { Label("Offer deliveries or rides", systemImage: "plus.circle.fill") }.buttonStyle(PrimaryButton()).accessibilityIdentifier("announceTransport")
                            Text("You choose your area, prices and hours. Exact addresses stay in private orders.").font(.footnote).foregroundStyle(MarketTheme.muted)
                        } else {
                            Picker("Service type", selection: $typeValue) { ForEach(NativeTransportType.allCases) { Text($0.label).tag($0.rawValue) } }.pickerStyle(.segmented).accessibilityIdentifier("transportType")
                            HStack {
                                TextField("City or area", text: $area).textFieldStyle(.plain).submitLabel(.search).focused($areaFocused).onSubmit { areaFocused = false; appliedArea = area.trimmingCharacters(in: .whitespacesAndNewlines) }
                                Button("Apply") { areaFocused = false; appliedArea = area.trimmingCharacters(in: .whitespacesAndNewlines) }
                            }.padding(14).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 15))
                            PlaceSearchButton(value: MarketDeliveryPlace(label: area, address: area)) { place in
                                area = place.label
                                appliedArea = place.label
                            }
                            Text("Public requests · agree on the route and price privately before taking a job.").font(.footnote).foregroundStyle(MarketTheme.muted)
                        }
                        let listings = self.listings
                        if listings.isEmpty { MarketEmptyState(symbol: "mappin.and.ellipse", title: section == "service" ? "No service listings" : "No matching requests", description: section == "service" ? "Tell people where and when you can help." : "Try another area or service type.") }
                        LazyVStack(alignment: .leading, spacing: 20) {
                            ForEach(listings) { listing in
                                Button { selected = listing } label: {
                                    VStack(alignment: .leading, spacing: 10) {
                                        HStack { Text(listing.title).font(.headline); Spacer(); Image(systemName: "chevron.right") }
                                        Label(listing.location.isEmpty ? "Area not specified" : listing.location, systemImage: "mappin.circle.fill").font(.subheadline).foregroundStyle(MarketTheme.muted)
                                        Text(listing.formattedPrice).font(.title3.weight(.semibold))
                                    }.padding(18).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
                                }.buttonStyle(.plain)
                            }
                        }
                    }
                    if store.demo { Text("Preview stays offline. Sample jobs are not real work.").font(.footnote).foregroundStyle(MarketTheme.muted) }
                }.padding(23)
            }.background(MarketTheme.paper).marketKeyboardDismissal().foregroundStyle(MarketTheme.ink).navigationTitle("Transport").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .confirmationAction) { MarketDoneButton { dismiss() } } }
                .refreshable { store.command(["type": "refresh"]) }
                .onAppear {
                    if previousFilter == nil { previousFilter = (store.snapshot.query, store.snapshot.side, store.snapshot.aiSearch, store.snapshot.networkOnly) }
                    if section != "jobs" { store.filter(query: "", side: section == "service" ? "offer" : "request", networkOnly: false) }
                }
                .task(id: "\(store.snapshot.side) \(store.snapshot.query)") {
                    // Known once their own offers are listed.
                    guard opensForm, store.snapshot.side == "offer", store.snapshot.query.isEmpty else { return }
                    opensForm = false
                    if section == "service", listings.isEmpty, !store.demo { compose = true }
                }
                .onChange(of: section) { value in
                    if value != "jobs" { store.filter(query: "", side: value == "service" ? "offer" : "request", networkOnly: false) }
                }
                .onDisappear {
                    #if !os(macOS)
                    // A phone sheet returns to the feed underneath it. Desktop
                    // sidebar navigation applies its destination's filter instead.
                    if let previousFilter { store.filter(query: previousFilter.query, side: previousFilter.side, aiSearch: previousFilter.ai, networkOnly: previousFilter.network) }
                    #endif
                }
                .onChange(of: toOrders) { value in if value { section = "jobs"; toOrders = false } }
                .marketPage(item: $selected) { listing in ListingDetailView(listing: listing, justPublished: listing.id == liveID, toOrders: $toOrders).marketSheetScope() }
                .marketPage(item: $order) { value in OrderDetailView(orderID: value.id).marketSheetScope() }
                .marketPage(isPresented: $compose, onDismiss: { liveID = published?.id; selected = published; published = nil }) { NewListingView(transport: type, published: $published).marketListingEditorSheetScope() }
        }
    }
    private func jobCard(_ job: MarketOrder) -> some View {
        Button { order = TransportOrderSelection(id: job.id) } label: {
            VStack(alignment: .leading, spacing: 12) {
                HStack { Text(job.title.isEmpty ? "Transport job" : job.title).font(.headline); Spacer(); Text(job.statusLabel).font(.caption.weight(.semibold)) }
                if let next = job.shipment.stops.first(where: { $0.status != "completed" && $0.courierPubkey == store.snapshot.publicKey }), !job.terminal {
                    Label(next.label.isEmpty ? "Next stop" : next.label, systemImage: "location.fill").font(.subheadline)
                    if !next.address.isEmpty { Text(next.address).font(.subheadline).foregroundStyle(MarketTheme.muted) }
                    if let eta = job.shipment.eta { Text("Expected \(Date(timeIntervalSince1970: Double(eta)).formatted(date: .abbreviated, time: .shortened))").font(.caption).foregroundStyle(MarketTheme.muted) }
                }
                if job.sync == "queued" { Text("Waiting to send").font(.caption).foregroundStyle(MarketTheme.muted) }
                Text("Open job").font(.subheadline.weight(.semibold)).foregroundStyle(MarketTheme.green)
            }.padding(18).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
        }.buttonStyle(.plain)
    }
}

private struct TransportOrderSelection: Identifiable { let id: String }
