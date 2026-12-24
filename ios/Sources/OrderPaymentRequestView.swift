import SwiftUI

/// Asks the buyer or customer for the agreed price. The amount is already filled in when its rate is known.
struct OrderPaymentRequestView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    let order: MarketOrder
    @State private var amount: String
    @State private var mint: String
    @State private var more = false
    private let mints: [String]
    init(order: MarketOrder) {
        self.order = order
        var mints = ["https://mint.coinos.io", "https://testnut.cashu.space"]
        #if DEBUG
        if let local = ProcessInfo.processInfo.environment["MARKET_ESCROW_TEST_MINT"], local.hasPrefix("http://127.0.0.1:") { mints.insert(local, at: 0) }
        #endif
        self.mints = mints
        _mint = State(initialValue: mints[0])
        _amount = State(initialValue: order.askSats.map(String.init) ?? "")
    }
    private var value: UInt64? { guard let value = UInt64(amount), value > 0, value <= 1_000_000_000_000 else { return nil }; return value }
    private var payer: String { let name = store.snapshot.people[order.buyer]?.name ?? ""; return name.isEmpty ? (order.deliveryRequest == nil ? "The buyer" : "The customer") : name }
    private var estimate: String? {
        guard let value, !NativeWalletUnits.isTest(mint), let rate = store.snapshot.satsDisplayPrice else { return nil }
        return NativeMoney.display(sats: value, currency: rate.currency, testOnly: false, rate: rate.amount, rateCurrency: rate.currency, stale: rate.stale)
    }
    var body: some View {
        MarketNavigationContainer {
            Form {
                Section {
                    if !order.items.isEmpty { LabeledContent("Agreed price", value: order.formattedTotal) }
                    HStack {
                        TextField("Amount", text: $amount).marketDecimalKeyboard().font(.system(size: 28, weight: .semibold)).accessibilityIdentifier("paymentRequestAmount")
                            .onChange(of: amount) { text in let digits = String(text.filter(\.isNumber).prefix(13)); if digits != text { amount = digits } }
                        Text(NativeWalletUnits.isTest(mint) ? "test sats" : "sats").foregroundStyle(MarketTheme.muted)
                    }
                    if let estimate { LabeledContent("At today’s rate", value: estimate).font(.subheadline).foregroundStyle(MarketTheme.muted) }
                } footer: {
                    Text("\(payer) sees the amount and pays from their wallet. You collect the money on this order.")
                }
                MarketInlineError()
                Button("Request payment") { request() }.buttonStyle(PrimaryButton(fullWidth: true)).disabled(value == nil || store.busy)
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).accessibilityIdentifier("sendPaymentRequest")
                Section {
                    DisclosureGroup("More options", isExpanded: $more) {
                        Picker("Wallet service", selection: $mint) { ForEach(mints, id: \.self) { Text(name($0)).tag($0) } }
                        Text("This service holds the money until you spend it or move it out.").font(.caption).foregroundStyle(MarketTheme.muted)
                    }
                }
            }.formStyle(.grouped).scrollContentBackground(.hidden).background(MarketTheme.paper).marketKeyboardDismissal()
                .navigationTitle("Request payment").marketInlineTitle().toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { dismiss() } } }
        }
    }
    private func name(_ mint: String) -> String {
        mint == "https://mint.coinos.io" ? "Coinos" : NativeWalletUnits.isTest(mint) ? "Testnut · test money" : NativeWalletUnits.mintName(mint)
    }
    private func request() {
        guard let value else { return }
        store.updateOrder(order.id, patch: ["payment": ["mint": mint, "amount": String(value), "unit": "sat", "status": "requested"]]) { if $0 { dismiss() } }
    }
}
