import SwiftUI

struct OrderArrangeDeliveryView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    let order: MarketOrder
    @State private var pickup = MarketDeliveryPlace(label: "Pickup")
    @State private var confirm = false
    @State private var destination = MarketDeliveryPlace(label: "Destination")
    @State private var selected: String?
    @State private var carried = ""
    @State private var error: String?
    /// What the page filled in by itself.
    @State private var filled: [String]?
    @State private var prior: (query: String, side: String, ai: Bool, network: Bool?)?
    private var merchant: Bool { order.seller == store.snapshot.publicKey }
    private var mayRequest: Bool { merchant ? order.canBookMerchantCourier(store.snapshot.publicKey) : order.canBookBuyerCourier(store.snapshot.publicKey) }
    private var services: [MarketListing] {
        let now = Int64(Date().timeIntervalSince1970)
        // Every courier is listed, so a new shop can deliver too. Those you used before and people you know come first, whoever just dropped a trip last.
        let distance = { (service: MarketListing) in dropped(service) ? Int.max : used(service) ? 0 : store.snapshot.people[service.author]?.connection.followDistance ?? .max - 1 }
        return store.snapshot.listings.filter { service in
            service.side == "offer" && service.status == "active" && (service.expiresAt ?? .max) > now &&
                service.author != order.seller && service.author != order.buyer && NativeTransportType.parcel.matches(service.transportType)
        }.enumerated().sorted { (distance($0.element), $0.offset) < (distance($1.element), $1.offset) }.map(\.element)
    }
    private func used(_ service: MarketListing) -> Bool { store.snapshot.used?.couriers.contains(service.author) == true }
    private func dropped(_ service: MarketListing) -> Bool { store.snapshot.used?.dropped?.contains(service.author) == true }
    @ViewBuilder private func familiarity(_ service: MarketListing) -> some View {
        let connection = store.snapshot.people[service.author]?.connection
        Group {
            if dropped(service) { Label("Couldn’t do it last time", systemImage: "calendar.badge.exclamationmark") }
            else if used(service) { Label("Delivered for you before", systemImage: "checkmark.seal.fill") }
            else if let connection, connection.followDistance != nil { Label(connection.description, systemImage: "person.2.fill") }
            else if store.snapshot.orders.contains(where: { $0.buyer == store.snapshot.publicKey && $0.seller == service.author && $0.deliveryRequest != nil }) { Label("Asked before", systemImage: "clock.arrow.circlepath") }
            else { Label("New to you", systemImage: "person.fill.questionmark") }
        }.font(.caption).foregroundStyle(MarketTheme.muted)
    }
    var body: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    if merchant { PrivateDeliveryPlaceField(place: $pickup, near: PlaceNear(destination.coordinates)) }
                    else if let pickup = order.shipment.stops.first { Text("Pickup").font(.headline); Text(pickup.address); if let point = pickup.coordinates { ShipmentMapView(route: MarketLiveMap(stops: [.init(id: "pickup", label: pickup.label, status: "pending", coordinates: point)])).frame(height: 180).clipShape(RoundedRectangle(cornerRadius: 16)) } }
                    PrivateDeliveryPlaceField(place: $destination, near: PlaceNear(merchant ? pickup.coordinates : order.shipment.stops.first?.coordinates))
                    VStack(alignment: .leading, spacing: 8) {
                        Text("What they carry").font(.headline)
                        TextField("What they carry", text: $carried, axis: .vertical).lineLimit(1...4).marketField().accessibilityIdentifier("courierCarries")
                        Text("Only the courier you choose sees this. Add how big or heavy it is.").font(.caption).foregroundStyle(MarketTheme.muted)
                    }
                    Text("Choose a delivery service").font(.title3.weight(.semibold))
                    let options = services
                    let provider = options.first { $0.id == selected }
                    if options.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            Text(merchant ? "No couriers found yet. You can also deliver it yourself and mark the order as on the way." : "No couriers found yet. Ask the seller to deliver it, or try again later.").font(.subheadline).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                            Button { store.command(["type": "refresh"]) } label: { Label("Look again", systemImage: "arrow.clockwise") }.buttonStyle(.bordered).disabled(store.busy)
                        }
                    }
                    LazyVStack(alignment: .leading, spacing: 22) {
                        ForEach(options) { service in
                            Button { selected = service.id } label: {
                                HStack(spacing: 12) { VStack(alignment: .leading, spacing: 6) { Text(service.title).font(.headline); Text([store.snapshot.people[service.author]?.displayName ?? "", service.formattedPrice].filter { !$0.isEmpty }.joined(separator: " · ")).font(.subheadline).foregroundStyle(MarketTheme.muted); familiarity(service); if selected == service.id { PersonRating(target: service.author) } }; Spacer(); Image(systemName: selected == service.id ? "checkmark.circle.fill" : "circle").marketFont(size: 22).foregroundStyle(selected == service.id ? MarketTheme.action : MarketTheme.muted) }
                                    .padding(16).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 17))
                            }.buttonStyle(.plain).accessibilityAddTraits(selected == service.id ? .isSelected : [])
                        }
                    }
                    Text(merchant ? "You pay the courier directly. Protected payment doesn’t cover the delivery. Confirm the address with the buyer in your order chat." : "You pay the courier directly. Protected payment doesn’t cover the delivery. The seller receives the courier’s profile and a pickup reference.").font(.caption).foregroundStyle(MarketTheme.muted)
                    MarketInlineError()
                    if let error { Text(error).foregroundStyle(.red).font(.caption) }
                    // Booked on another device while this form was open.
                    if !mayRequest { Text(order.courierBooked ? "This order has a courier already." : "This order can’t get a courier now.").marketFont(size: 14).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("courierBooked") }
                    Button("Review delivery request") {
                        do {
                            if merchant { _ = try pickup.projection() }
                            _ = try destination.projection()
                            error = nil
                            confirm = true
                        } catch { self.error = error.localizedDescription }
                    }.buttonStyle(PrimaryButton()).disabled(store.busy || !mayRequest || provider == nil)
                        .accessibilityIdentifier("reviewCourierRequest")
                        .alert("Send a private delivery request?", isPresented: $confirm, presenting: provider) { service in
                            Button("Send request") {
                                guard mayRequest, services.contains(where: { $0.id == service.id }) else { return }
                                store.requestDelivery(sourceOrderID: order.id, listing: service, pickup: merchant ? pickup : nil, destination: destination, note: String(carried.trimmingCharacters(in: .whitespacesAndNewlines).prefix(500))) { success in if success { dismiss() } }
                            }
                            Button("Cancel", role: .cancel) {}
                        } message: { service in
                            Text("\(service.title) · \(service.formattedPrice)\nPickup: \(merchant ? pickup.address : order.shipment.stops.first?.address ?? "")\nDestination: \(destination.address)\(carried.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "" : "\nThey carry: " + carried.trimmingCharacters(in: .whitespacesAndNewlines))\nOnly this courier sees the addresses.")
                        }
                }.padding(24)
            }.marketKeyboardDismissal().background(MarketTheme.paper).foregroundStyle(MarketTheme.ink).navigationTitle("Book a courier").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { dismiss() } } }
                // Whoever has typed something leaves with Cancel, not with a slip of the thumb.
                .interactiveDismissDisabled(filled != nil && filled != [pickup.address, destination.address, carried])
                .onAppear { if prior == nil {
                    // Nobody types it again when they need another courier.
                    let last = store.snapshot.orders.courierJob(of: order), trip = last?.deliveryRequest
                    carried = last.map(\.note).flatMap { $0.isEmpty ? nil : $0 } ?? order.contents
                    if let trip { if merchant { pickup = trip.pickup }; destination = trip.destination }
                    if merchant, pickup.address.isEmpty, let place = store.snapshot.used?.pickup { pickup = MarketDeliveryPlace(label: "Pickup", address: place.address, coordinates: place.coordinates) }; if merchant, let place = order.deliverTo, destination.address.isEmpty { destination = MarketDeliveryPlace(label: "Destination", address: place.address, coordinates: place.coordinates) }; prior = (store.snapshot.query, store.snapshot.side, store.snapshot.aiSearch, store.snapshot.networkOnly); store.filter(query: "", side: "offer", networkOnly: false) } }
                .onAppear { if filled == nil { filled = [pickup.address, destination.address, carried] } }
                .onDisappear { if let prior { store.filter(query: prior.query, side: prior.side, aiSearch: prior.ai, networkOnly: prior.network) } }
        }
    }
}
