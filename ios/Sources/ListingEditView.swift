import SwiftUI

/// Changes the words and prices of an own listing, and can add protected payment. Photos, area and dates stay as they are.
struct ListingEditView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    /// What this page opened with, so that news of the listing never looks like a change made here.
    @State private var listing: MarketListing
    @State private var title: String
    @State private var price: String
    @State private var currency: String
    @State private var deliveryCost: String
    @State private var description: String
    @State private var protect = false
    private let saved: () -> Void
    init(listing: MarketListing, saved: @escaping () -> Void) {
        self.saved = saved
        _listing = State(initialValue: listing)
        _title = State(initialValue: listing.title); _price = State(initialValue: listing.price); _currency = State(initialValue: Self.known(listing.currency))
        _deliveryCost = State(initialValue: listing.deliveryCost?.price ?? ""); _description = State(initialValue: listing.description)
    }
    private static func known(_ currency: String) -> String { currency.uppercased() == "SAT" ? "SATS" : currency.uppercased() }
    private static func name(_ currency: String) -> String { currency == "SATS" ? "sats" : ["TESTSAT", "TESTSATS"].contains(currency) ? "test sats" : currency }
    private var currencies: [String] { let own = Self.known(listing.currency); return (NewListingView.currencies.contains(own) ? [] : [own]) + NewListingView.currencies }
    /// Only what this person changed is sent, so nothing else is rewritten.
    private var changes: [String: Any] {
        var changes: [String: Any] = [:]
        if title != listing.title { changes["title"] = title }
        if price != listing.price { changes["price"] = price }
        if currency != Self.known(listing.currency), !price.isEmpty || !deliveryCost.isEmpty { changes["currency"] = currency }
        if deliveryCost != listing.deliveryCost?.price ?? "" { changes["delivery_cost"] = deliveryCost }
        if description != listing.description { changes["description"] = description }
        if protect { changes["protect"] = true }
        return changes
    }
    /// It can be added here, never by itself. An escrow provider’s own listing is not something to buy.
    private var canProtect: Bool { listing.escrow == nil && store.snapshot.settings.escrowUi && listing.tags?.contains("escrow-provider") != true }
    var body: some View {
        MarketNavigationContainer {
            Form {
                Section("Title") { TextField("Title", text: $title).labelsHidden().accessibilityIdentifier("editListingTitle") }
                Section(listing.side == "offer" ? "Price" : "Budget") {
                    HStack { TextField("Price or budget", text: $price, prompt: Text("Optional")).labelsHidden().marketDecimalKeyboard().accessibilityIdentifier("editListingPrice"); Picker("Currency", selection: $currency) { ForEach(currencies, id: \.self) { Text(Self.name($0)).tag($0) } }.labelsHidden().fixedSize() }
                }
                if listing.hasGoodsFulfillment {
                    Section {
                        HStack { TextField("Delivery cost", text: $deliveryCost, prompt: Text("Optional")).labelsHidden().marketDecimalKeyboard().accessibilityIdentifier("editListingDelivery"); Text(Self.name(currency)).foregroundStyle(MarketTheme.muted) }
                    } header: { Text("Delivery cost") } footer: { Text("Leave it empty to agree on it with each buyer. 0 is free.") }
                }
                if canProtect {
                    Section { Toggle("Offer protected payment", isOn: $protect).accessibilityIdentifier("editListingProtection") } footer: {
                        Text(NewListingView.protection(protect, side: listing.side, transport: listing.isTransportService))
                    }
                }
                Section("Description") { TextField("Description", text: $description, axis: .vertical).labelsHidden().lineLimit(4...12).accessibilityIdentifier("editListingDescription") }
                Section {
                    MarketInlineError()
                    Button("Save changes") { save() }.buttonStyle(PrimaryButton(fullWidth: true)).disabled(changes.isEmpty || store.busy || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty).accessibilityIdentifier("saveListing")
                } footer: { Text("Orders you already have keep their price.") }
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
            }
            // Without any amount yet, it starts in the seller's own currency.
            .onAppear { let own = Self.known(store.snapshot.settings.currency); if listing.price.isEmpty, listing.deliveryCost == nil, NewListingView.currencies.contains(own) { currency = own } }
            .formStyle(.grouped).scrollContentBackground(.hidden).background(MarketTheme.paper).marketKeyboardDismissal()
                .navigationTitle("Edit listing").marketInlineTitle().toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { dismiss() } } }
        }
    }
    private func save() {
        store.command(["type": "edit", "id": listing.id].merging(changes) { $1 }) { if $0 { saved(); dismiss() } }
    }
}
