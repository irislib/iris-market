import SwiftUI

/// Changes the words and prices of an own listing. Photos, area and dates stay as they are.
struct ListingEditView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    /// What this page opened with, so that news of the listing never looks like a change made here.
    @State private var listing: MarketListing
    @State private var title: String
    @State private var price: String
    @State private var deliveryCost: String
    @State private var description: String
    init(listing: MarketListing) {
        _listing = State(initialValue: listing)
        _title = State(initialValue: listing.title); _price = State(initialValue: listing.price)
        _deliveryCost = State(initialValue: listing.deliveryCost?.price ?? ""); _description = State(initialValue: listing.description)
    }
    private var unit: String { ["SAT", "SATS"].contains(listing.currency.uppercased()) ? "sats" : ["TESTSAT", "TESTSATS"].contains(listing.currency.uppercased()) ? "test sats" : listing.currency }
    /// Only what this person changed is sent, so nothing else is rewritten.
    private var changes: [String: Any] {
        var changes: [String: Any] = [:]
        if title != listing.title { changes["title"] = title }
        if price != listing.price { changes["price"] = price }
        if deliveryCost != listing.deliveryCost?.price ?? "" { changes["delivery_cost"] = deliveryCost }
        if description != listing.description { changes["description"] = description }
        return changes
    }
    var body: some View {
        MarketNavigationContainer {
            Form {
                Section("Title") { TextField("Title", text: $title).labelsHidden().accessibilityIdentifier("editListingTitle") }
                Section(listing.side == "offer" ? "Price" : "Budget") {
                    HStack { TextField("Price or budget", text: $price, prompt: Text("Optional")).labelsHidden().marketDecimalKeyboard().accessibilityIdentifier("editListingPrice"); Text(unit).foregroundStyle(MarketTheme.muted) }
                }
                if listing.hasGoodsFulfillment {
                    Section {
                        HStack { TextField("Delivery cost", text: $deliveryCost, prompt: Text("Optional")).labelsHidden().marketDecimalKeyboard().accessibilityIdentifier("editListingDelivery"); Text(unit).foregroundStyle(MarketTheme.muted) }
                    } header: { Text("Delivery cost") } footer: { Text("Leave it empty to agree on it with each buyer. 0 is free.") }
                }
                Section("Description") { TextField("Description", text: $description, axis: .vertical).labelsHidden().lineLimit(4...12).accessibilityIdentifier("editListingDescription") }
                Section {
                    MarketInlineError()
                    Button("Save changes") { save() }.buttonStyle(PrimaryButton(fullWidth: true)).disabled(changes.isEmpty || store.busy || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty).accessibilityIdentifier("saveListing")
                } footer: { Text("Orders you already have keep their price.") }
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
            }.formStyle(.grouped).scrollContentBackground(.hidden).background(MarketTheme.paper).marketKeyboardDismissal()
                .navigationTitle("Edit listing").marketInlineTitle().toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { dismiss() } } }
        }
    }
    private func save() {
        store.command(["type": "edit", "id": listing.id].merging(changes) { $1 }) { if $0 { dismiss() } }
    }
}
