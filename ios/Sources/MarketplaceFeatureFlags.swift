import SwiftUI

struct MarketplaceFeatureFlags: View {
    @EnvironmentObject private var store: MarketStore
    @State private var offeringEscrow = false
    @State private var published: MarketListing?
    @State private var selected: MarketListing?
    private func toggle(_ key: WritableKeyPath<MarketSettings, Bool>) -> Binding<Bool> {
        Binding(get: { store.snapshot.settings[keyPath: key] }, set: { enabled in
            var settings = store.snapshot.settings
            settings[keyPath: key] = enabled
            store.saveSettings(settings, key: "", replaceKey: false)
        })
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Optional marketplace tools", systemImage: "slider.horizontal.3").font(.headline)
            PrivateMatchingSettings()
            Toggle("Protected payments", isOn: toggle(\.escrowUi))
            Text("Money stays locked until the buyer has the order. An escrow provider helps if something goes wrong.").font(.caption).foregroundStyle(.secondary)
            if store.snapshot.settings.escrowUi && store.snapshot.canSign && !store.demo {
                Button("Offer escrow services") { offeringEscrow = true }.font(.system(size: 14, weight: .semibold)).accessibilityIdentifier("offerEscrowServices")
            }
        }.padding(20).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 23))
            .marketPage(isPresented: $offeringEscrow, onDismiss: { selected = published; published = nil }) { NewListingView(providerService: true, onPublished: { published = $0 }).marketListingEditorSheetScope() }
            .marketPage(item: $selected) { ListingDetailView(listing: $0).marketSheetScope() }
    }
}
