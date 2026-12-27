import SwiftUI

/// Where an address probably is when its text names no town: the other end of the trip, or where the driver works.
struct PlaceNear: Encodable, Equatable {
    var point: [Double]?
    var area: MarketAreaGeometry?
    var town: String?
    init(_ point: [Double]?) { self.point = point }
    /// The other end of the trip says more than where the driver works.
    init(_ other: MarketDeliveryPlace, or listing: MarketListing) {
        point = other.coordinates ?? (listing.serviceAreas == nil ? listing.coordinates : nil)
        area = other.coordinates == nil ? listing.serviceAreas?.pickup : nil
        town = listing.location.isEmpty ? nil : listing.location
    }
}

struct PrivateDeliveryPlaceField: View {
    @Binding var place: MarketDeliveryPlace
    var near: PlaceNear? = nil
    @FocusState private var typing: Bool
    /// What the field said when the map point was chosen.
    @State private var named: String?
    /// An address wraps on screen but is one line, so return means done.
    private func type(_ text: String) {
        if text.contains(where: \.isNewline) { typing = false }
        let address = String(text.filter { !$0.isNewline }.prefix(500))
        guard address != place.address else { return }
        // A flat number or a door code describes the chosen point. A different address needs a new one.
        if let point = place.coordinates {
            let chosen = named ?? place.address
            let same = chosen == marketPointName(point) || MarketDeliveryPlace.address(address, continues: chosen)
            if address.isEmpty || !same { place.coordinates = nil; named = nil } else { named = chosen }
        }
        place.address = address
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(place.label).font(.headline)
            TextField("Address or meeting point", text: Binding(get: { place.address }, set: type), axis: .vertical).focused($typing).submitLabel(.done).lineLimit(1...4).textContentType(.fullStreetAddress).autocorrectionDisabled().marketField()
                .accessibilityIdentifier("deliveryPlaceAddress." + place.label.lowercased())
            if place.coordinates != nil {
                if place.approximate == true { Label("Near this address. The map doesn’t know the number, so move the pin to the door.", systemImage: "exclamationmark.circle.fill").font(.caption).fixedSize(horizontal: false, vertical: true) }
                else { Label("On the map", systemImage: "checkmark.circle.fill").font(.caption).foregroundStyle(MarketTheme.muted) }
            }
            let missing = place.coordinates == nil && !place.address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            // Otherwise the keyboard comes back when the map closes.
            PlaceSearchButton(value: place, near: near, opens: { typing = false }, title: missing ? "Find it on the map" : place.coordinates != nil ? "Change on the map" : "Search places") { found in
                // The field keeps its own name; the map only fills in where it is.
                let label = place.label
                place = found; place.label = label; named = found.address
            }
            if missing { Text("Then everyone in the order can follow it on the map.").font(.caption).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true) }
        }
    }
}

/// Names a map point that has no address yet.
func marketPointName(_ point: [Double]) -> String { point.count == 2 ? String(format: "%.4f, %.4f", point[1], point[0]) : "" }

/// A searchable place draft. Manual text stays editable; only an explicit map selection is applied.
struct PlaceSearchButton: View {
    var value: MarketDeliveryPlace?
    var near: PlaceNear? = nil
    var opens: () -> Void = {}
    var title = "Search places"
    let onSelect: (MarketDeliveryPlace) -> Void
    @State private var choosing = false
    @State private var draft: MarketDeliveryPlace?
    var body: some View {
        Button {
            opens()
            draft = value ?? MarketDeliveryPlace(label: "Meeting point")
            choosing = true
        } label: {
            Label(title, systemImage: "magnifyingglass")
        }
        .accessibilityHint("Search for a town, address, or meeting point, then choose it on the map.")
        .marketPage(isPresented: $choosing, onDismiss: {
            // A map point alone is enough: name it by its coordinates when no address was typed.
            guard var draft, MarketShipment.validCoordinates(draft.coordinates) || !draft.address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            if draft.address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, let point = draft.coordinates { draft.address = marketPointName(point) }
            onSelect(draft)
        }) { PrivatePlaceMapEditor(place: $draft, near: near).marketSheetScope() }
    }
}

import WebKit
import CoreLocation

/// An isolated private meeting-point draft. No account or order identifier enters the map.
struct PrivatePlaceMapEditor: View {
    @Binding var place: MarketDeliveryPlace?
    var near: PlaceNear? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var title = "Choose a place"
    @State private var failed = false
    @State private var loading = true
    @State private var retry = 0
    var body: some View {
        MarketNavigationContainer {
            ZStack {
                PrivatePlaceMapContent(place: $place, near: near, retry: retry, onReady: { loading = false }, onFailure: { failed = true })
                if failed { MarketMapUnavailable { failed = false; loading = true; retry += 1 } } else if loading { MarketMapLoading() }
            }.navigationTitle(title)
                // What the place is for. Choosing one changes its label.
                .onAppear { if let place, !place.label.isEmpty, ![place.address, "Meeting point"].contains(place.label) { title = place.label } }.marketInlineTitle()
                .toolbar { ToolbarItem(placement: .confirmationAction) { MarketDoneButton { dismiss() } } }
        }
    }
}

private struct PrivatePlaceMapContent: MarketMapRepresentable {
    @Binding var place: MarketDeliveryPlace?
    let near: PlaceNear?
    let retry: Int
    let onReady: () -> Void
    let onFailure: () -> Void
    @Environment(\.colorScheme) private var scheme
    func makeCoordinator() -> Coordinator { Coordinator() }
    #if os(macOS)
    func makeNSView(context: Context) -> WKWebView { make(context) }
    func updateNSView(_ view: WKWebView, context: Context) { update(context) }
    static func dismantleNSView(_ view: WKWebView, coordinator: Coordinator) { coordinator.close() }
    #else
    func makeUIView(context: Context) -> WKWebView { make(context) }
    func updateUIView(_ view: WKWebView, context: Context) { update(context) }
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) { coordinator.close() }
    #endif
    private func make(_ context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.userContentController.add(context.coordinator, name: "marketMap")
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        context.coordinator.web = web
        update(context)
        return web
    }
    private func update(_ context: Context) {
        let coordinator = context.coordinator
        coordinator.changed = { place = $0 }; coordinator.loaded = onReady; coordinator.failure = onFailure; coordinator.near = near
        coordinator.update(place: place, dark: scheme == .dark, retry: retry)
    }
    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, CLLocationManagerDelegate {
        weak var web: WKWebView?
        var changed: ((MarketDeliveryPlace?) -> Void)?
        var loaded: (() -> Void)?
        var failure: (() -> Void)?
        var near: PlaceNear?
        private var place: MarketDeliveryPlace?
        private var dark = false, ready = false, closed = false
        private var retry = -1
        private var manager: CLLocationManager?
        private var locationID: String?
        private var readinessTimer: Timer?
        private func trusted(_ url: URL?) -> Bool {
            guard let url, url.scheme == "https", url.host == "market.iris.to", url.port == nil, url.user == nil, url.password == nil,
                  ["/native-map", "/native-map.html"].contains(url.path) else { return false }
            return URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "mode" })?.value == "place"
        }
        func update(place: MarketDeliveryPlace?, dark: Bool, retry: Int) {
            guard !closed else { return }
            let needsUpdate = self.place != place || self.dark != dark
            self.place = place; self.dark = dark
            if self.retry != retry {
                self.retry = retry; ready = false
                web?.load(URLRequest(url: URL(string: "https://market.iris.to/native-map?native=1&mode=place&theme=\(dark ? "dark" : "light")")!))
            } else if needsUpdate { send() }
        }
        private func send() {
            guard ready, !closed, trusted(web?.url) else { return }
            let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
            var sent = place; sent?.approximate = nil
            guard let raw = try? encoder.encode(sent), let json = String(data: raw, encoding: .utf8) else { return }
            let hint = near.flatMap { try? encoder.encode($0) }.flatMap { String(data: $0, encoding: .utf8) } ?? "null"
            web?.evaluateJavaScript("window.marketPlace?.setNear?.(\(hint));window.marketPlace?.setValue(\(json));window.marketPlace?.setDark(\(dark));", completionHandler: nil)
        }
        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard !closed, message.frameInfo.isMainFrame, trusted(message.frameInfo.request.url), trusted(web?.url),
                  let value = message.body as? [String: Any], let type = value["type"] as? String else { return }
            if type == "ready", value["mode"] as? String == "place", value["version"] as? Int == 1 { ready = true; readinessTimer?.invalidate(); loaded?(); send() }
            else if type == "place", Set(value.keys).isSubset(of: ["type", "place"]), let area = value["place"],
                    JSONSerialization.isValidJSONObject(["area": area]),
                    let data = try? JSONSerialization.data(withJSONObject: area, options: [.fragmentsAllowed]), data.count <= 4096 {
                if area is NSNull { place = nil; changed?(nil) }
                else if let decoded = try? JSONDecoder().decode(MarketDeliveryPlace.self, from: data), decoded.label.count <= 120, decoded.address.count <= 500, decoded.coordinates == nil || MarketShipment.validCoordinates(decoded.coordinates) { place = decoded; changed?(decoded) }
            } else if type == "locate", let id = value["id"] as? String, id.count <= 20, id.allSatisfy(\.isNumber) {
                if let previous = locationID { finishLocation(previous, point: nil) }
                locationID = id
                let next = manager ?? CLLocationManager(); manager = next; next.delegate = self
                next.desiredAccuracy = kCLLocationAccuracyHundredMeters
                switch next.authorizationStatus {
                case .authorizedAlways, .authorizedWhenInUse: next.requestLocation()
                case .notDetermined: next.requestWhenInUseAuthorization()
                default: finishLocation(id, point: nil)
                }
            }
        }
        func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
            guard let id = locationID, !closed else { return }
            switch manager.authorizationStatus {
            case .authorizedAlways, .authorizedWhenInUse: manager.requestLocation()
            case .denied, .restricted: finishLocation(id, point: nil)
            default: break
            }
        }
        func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
            guard let id = locationID else { return }
            guard let location = locations.last, abs(location.timestamp.timeIntervalSinceNow) < 120, location.horizontalAccuracy >= 0,
                  CLLocationCoordinate2DIsValid(location.coordinate) else { finishLocation(id, point: nil); return }
            finishLocation(id, point: [location.coordinate.longitude, location.coordinate.latitude])
        }
        func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) { if let id = locationID { finishLocation(id, point: nil) } }
        private func finishLocation(_ id: String, point: [Double]?) {
            locationID = nil; manager?.stopUpdatingLocation()
            guard !closed, ready, trusted(web?.url), let data = try? JSONSerialization.data(withJSONObject: ["id": id, "point": point as Any? ?? NSNull()]),
                  let raw = String(data: data, encoding: .utf8) else { return }
            web?.evaluateJavaScript("(()=>{const v=\(raw);window.marketPlace?.setLocation(v.id,v.point);})();", completionHandler: nil)
        }
        func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) { decisionHandler(!closed && trusted(action.request.url) && action.targetFrame?.isMainFrame == true ? .allow : .cancel) }
        func webView(_ view: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            ready = false; locationID = nil; manager?.stopUpdatingLocation(); readinessTimer?.invalidate()
            readinessTimer = Timer.scheduledTimer(withTimeInterval: 12, repeats: false) { [weak self] _ in guard let self, !self.closed, !self.ready else { return }; self.failure?() }
        }
        func webView(_ view: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            if response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 400 { failure?(); decisionHandler(.cancel) } else { decisionHandler(closed ? .cancel : .allow) }
        }
        func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { if (error as NSError).code != NSURLErrorCancelled { failure?() } }
        func webView(_ view: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failure?() }
        func webViewWebContentProcessDidTerminate(_ view: WKWebView) { failure?() }
        func close() { closed = true; readinessTimer?.invalidate(); manager?.stopUpdatingLocation(); manager?.delegate = nil; locationID = nil; web?.stopLoading(); web?.configuration.userContentController.removeScriptMessageHandler(forName: "marketMap"); web?.navigationDelegate = nil; web = nil }
    }
}
