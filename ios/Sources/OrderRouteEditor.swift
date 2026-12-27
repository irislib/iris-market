import SwiftUI

private final class SortedCourierCache {
    private var revision: UInt64 = .max
    private var owner = ""
    private var couriers: [MarketPerson] = []

    func resolve(snapshot: MarketSnapshot) -> [MarketPerson] {
        if revision == snapshot.revision && owner == snapshot.publicKey { return couriers }
        revision = snapshot.revision
        owner = snapshot.publicKey
        couriers = Array(
            snapshot.people.values
                .filter { $0.author != snapshot.publicKey }
                .sorted { $0.displayName.localizedCaseInsensitiveCompare($1.displayName) == .orderedAscending }
                .prefix(80)
        )
        return couriers
    }
}

struct OrderRouteEditor: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    let order: MarketOrder
    @State private var stops: [MarketStopDraft]
    @State private var tracking: String
    @State private var hasETA: Bool
    @State private var eta: Date
    @State private var error: String?
    @State private var courierCache = SortedCourierCache()
    init(order: MarketOrder) {
        self.order = order
        var stops = order.shipment.stops.map { MarketStopDraft(stop: $0) }
        if stops.isEmpty && [MarketFulfillment.pickup.rawValue, MarketFulfillment.buyerCourier.rawValue].contains(order.fulfillment ?? "") {
            var pickup = MarketStopDraft()
            pickup.label = "Pickup"
            stops = [pickup]
        }
        _stops = State(initialValue: stops)
        _tracking = State(initialValue: order.shipment.trackingUrl ?? "")
        _hasETA = State(initialValue: order.shipment.eta != nil)
        _eta = State(initialValue: order.shipment.eta.map { Date(timeIntervalSince1970: Double($0)) } ?? Date())
    }
    var body: some View {
        let sortedCouriers = courierCache.resolve(snapshot: store.snapshot)
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    ForEach($stops) { $stop in
                        StopEditor(stop: $stop, number: (stops.firstIndex { $0.id == stop.id } ?? 0) + 1, people: store.snapshot.people, couriers: sortedCouriers, owner: store.snapshot.publicKey,
                                   remove: { stops.removeAll { $0.id == stop.id } }, moveUp: { moveUp(stop.id) })
                    }
                    if stops.count < 12 { Button { stops.append(MarketStopDraft()) } label: { Label("Add stop", systemImage: "plus") }.buttonStyle(PrimaryButton(dark: false)).accessibilityIdentifier("addDeliveryStop") }
                    TextField("Tracking link · optional", text: $tracking).marketURLKeyboard().marketNoAutocapitalization().autocorrectionDisabled().padding(15).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 15))
                    Toggle("Expected arrival", isOn: $hasETA)
                    if hasETA { DatePicker("Arrival", selection: $eta, displayedComponents: [.date, .hourAndMinute]).labelsHidden() }
                    if let error { Text(error).marketFont(size: 13).foregroundStyle(.red) }
                    MarketInlineError()
                    Button { save() } label: { Text("Save route") }.buttonStyle(PrimaryButton()).disabled(store.busy || store.demo).accessibilityIdentifier("saveDeliveryRoute")
                }.padding(24)
            }.background(MarketTheme.paper).foregroundStyle(MarketTheme.ink).navigationTitle("Delivery route").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { dismiss() } } }
        }
    }
    private func moveUp(_ id: String) { if let index = stops.firstIndex(where: { $0.id == id }), index > 0 { stops.swapAt(index, index - 1) } }
    private func save() {
        do {
            if let first = stops.first, order.fulfillment == MarketFulfillment.buyerCourier.rawValue || order.fulfillment == MarketFulfillment.pickup.rawValue {
                guard !first.address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw MarketRouteError.message("Enter a pickup address or meeting point.") }
            }
            let patch = try marketRoutePatch(stops: stops, tracking: tracking, eta: hasETA ? eta : nil)
            error = nil
            store.updateOrder(order.id, patch: patch) { if $0 { dismiss() } }
        } catch { self.error = error.localizedDescription }
    }
}

private struct StopEditor: View {
    @Binding var stop: MarketStopDraft
    let number: Int
    let people: [String: MarketPerson]
    let couriers: [MarketPerson]
    let owner: String
    let remove: () -> Void
    let moveUp: () -> Void
    @State private var showPosition = false
    private var mapPlace: MarketDeliveryPlace {
        let point: [Double]? = Double(stop.longitude).flatMap { longitude in Double(stop.latitude).map { [longitude, $0] } }
        return MarketDeliveryPlace(label: stop.label.isEmpty ? "Meeting point" : stop.label, address: stop.address, coordinates: point)
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 15) {
            HStack {
                Text("Stop \(number)").marketFont(size: 15, weight: .semibold); Spacer()
                if number > 1 { Button(action: moveUp) { Image(systemName: "arrow.up") }.accessibilityLabel("Move stop \(number) up") }
                Button(action: remove) { Image(systemName: "xmark.circle.fill") }.accessibilityLabel("Remove stop \(number)")
            }
            TextField("Stop name", text: $stop.label)
            TextField("Address", text: $stop.address, axis: .vertical).lineLimit(1...3)
            PlaceSearchButton(value: mapPlace) { place in
                stop.address = place.address
                if stop.label.isEmpty { stop.label = place.label }
                if let point = place.coordinates { stop.longitude = String(point[0]); stop.latitude = String(point[1]); showPosition = true }
            }

            DisclosureGroup("Map position", isExpanded: $showPosition) {
                VStack(alignment: .leading, spacing: 12) {
                    TextField("Latitude", text: $stop.latitude).marketNoAutocapitalization().autocorrectionDisabled()
                    TextField("Longitude", text: $stop.longitude).marketNoAutocapitalization().autocorrectionDisabled()
                }.padding(.top, 12)
            }.marketFont(size: 13)
            if !stop.courier.isEmpty { UserRow(person: people[stop.courier] ?? .unnamed(stop.courier), subtitle: "Courier", size: 32) }
            Menu {
                Button("No courier") { stop.courier = "" }
                Button("I'll handle this stop") { stop.courier = owner }
                ForEach(couriers) { person in
                    Button { stop.courier = person.author } label: { Text(person.displayName) }
                }
            } label: { Label(stop.courier.isEmpty ? "Assign courier" : "Change courier", systemImage: "person.crop.circle") }.marketFont(size: 13, weight: .medium)
        }.textFieldStyle(.plain).padding(18).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
            .onAppear { showPosition = !stop.latitude.isEmpty || !stop.longitude.isEmpty }
    }
}
