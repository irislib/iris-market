import SwiftUI
import CoreLocation

/// Shares this phone's position with the people in one order, only after the person taps the button.
/// Goes on while they use a map app, always with the system's location indicator. Ends on Stop, when the order is done, or after an hour.
@MainActor final class LocationShare: NSObject, ObservableObject, CLLocationManagerDelegate {
    /// The order whose people can follow this phone now.
    @Published private(set) var order: String?
    /// Why sharing for `failed` did not start or go on.
    @Published private(set) var error: String?
    private(set) var failed: String?
    private weak var store: MarketStore?
    private var manager: CLLocationManager?
    /// Waits for the system's permission question.
    private var wanted: MarketOrder?
    private var owner = "", stop = ""
    private var ends = Date.distantPast, sentAt = Date.distantPast
    private var latest: (point: [Double], at: Date)?
    private var clock: Timer?

    func start(_ target: MarketOrder, in store: MarketStore) {
        guard order != target.id else { return }
        end(); self.store = store; error = nil
        if manager == nil {
            manager = CLLocationManager(); manager?.delegate = self; manager?.desiredAccuracy = kCLLocationAccuracyNearestTenMeters; manager?.distanceFilter = 10
            #if os(iOS)
            manager?.allowsBackgroundLocationUpdates = true; manager?.showsBackgroundLocationIndicator = true
            manager?.pausesLocationUpdatesAutomatically = false; manager?.activityType = .otherNavigation
            #endif
        }
        guard CLLocationManager.locationServicesEnabled(), let manager else { fail(target.id, "Turn on location services to share your position."); return }
        switch manager.authorizationStatus {
        case .notDetermined: wanted = target; manager.requestWhenInUseAuthorization()
        case .authorizedAlways, .authorizedWhenInUse: begin(target)
        default: fail(target.id, "Allow location access in system settings to share your position.")
        }
    }
    private func begin(_ target: MarketOrder) {
        guard let store, let next = target.shareTo else { return }
        wanted = nil; owner = store.snapshot.publicKey; stop = next; sentAt = .distantPast; latest = nil
        ends = Date().addingTimeInterval(3600); order = target.id; manager?.startUpdatingLocation()
        let timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in Task { @MainActor in self?.follow() } }
        timer.tolerance = 1.0
        clock = timer
    }
    func end(_ problem: String? = nil) {
        let id = order
        clock?.invalidate(); clock = nil; manager?.stopUpdatingLocation(); wanted = nil; latest = nil; order = nil
        if let id { failed = id; error = problem; if current(id)?.terminal == false { store?.updateOrder(id, patch: ["location": NSNull()]) } }
    }
    private func fail(_ id: String, _ text: String) { end(); failed = id; error = text }
    private func current(_ id: String) -> MarketOrder? { store?.snapshot.publicKey == owner ? store?.snapshot.orders.first { $0.id == id } : nil }
    /// Goes on to the next stop, so the customer can follow the whole trip, and ends with the order.
    private func follow() {
        guard let order else { return }
        guard Date() < ends, let next = current(order)?.shareTo else { end(); return }
        if next != stop { stop = next; sentAt = .distantPast }
        // Movement is all the phone reports. Someone waiting at a counter is still there, but not for ever when the signal is gone.
        if let latest, Date().timeIntervalSince(latest.at) < 600, Date().timeIntervalSince(sentAt) >= 30 { send(latest.point) }
    }
    private func send(_ point: [Double]) {
        guard let order else { return }
        sentAt = Date()
        store?.updateOrder(order, patch: ["location": ["coordinates": point, "stopId": stop]]) { [weak self] sent in
            guard let self, !sent, self.order == order else { return }
            self.end(self.current(order)?.shareTo == nil ? nil : "Location sharing stopped. Try again.")
        }
    }
    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let authorization = manager.authorizationStatus
        Task { @MainActor in
            switch authorization {
            case .notDetermined: break
            case .authorizedAlways, .authorizedWhenInUse: if let wanted = self.wanted { self.begin(wanted) }
            default: if let id = self.wanted?.id ?? self.order { self.fail(id, "Allow location access in system settings to share your position.") }
            }
        }
    }
    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let location = locations.last else { return }
        Task { @MainActor in
            guard self.order != nil, location.timestamp.timeIntervalSinceNow <= 0, location.timestamp.timeIntervalSinceNow > -120, location.horizontalAccuracy >= 0, CLLocationCoordinate2DIsValid(location.coordinate) else { return }
            let point = [location.coordinate.longitude, location.coordinate.latitude]
            self.latest = (point, Date())
            if Date().timeIntervalSince(self.sentAt) >= 15 { self.send(point) }
        }
    }
    /// A tunnel or a lift is no reason to stop.
    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        Task { @MainActor in if let id = self.order, self.latest == nil { self.fail(id, "Could not get your position. Try sharing again.") } }
    }
}

struct OrderLocationSharing: View {
    @EnvironmentObject private var store: MarketStore
    let order: MarketOrder
    var active = true
    var body: some View { Control(share: store.locationShare, order: order, active: active) }

    private struct Control: View {
        @EnvironmentObject private var store: MarketStore
        @ObservedObject var share: LocationShare
        let order: MarketOrder
        let active: Bool
        private var sharing: Bool { share.order == order.id }
        var body: some View {
            VStack(alignment: .leading, spacing: 10) {
                Button { if sharing { share.end() } else { share.start(order, in: store) } } label: { Label(sharing ? "Stop sharing location" : "Share live location", systemImage: sharing ? "location.slash.fill" : "location.fill") }.disabled(order.shareTo == nil || !active || store.demo)
                Text(sharing ? "Sharing until \(order.live?.map.ride == true ? "the trip ends" : "the order arrives"), for up to one hour. You can use other apps meanwhile." : order.deliveryRequest?.collection != nil ? "Only the sender and the receiver can see it." : "Shared privately with the people in this order.").font(.caption).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                if let error = share.error, share.failed == order.id { Text(error).font(.caption).foregroundStyle(.red) }
            }
        }
    }
}
