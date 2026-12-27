import SwiftUI

/// Asks the buyer or customer for the agreed price. The amount is already filled in when its rate is known.
struct OrderPaymentRequestView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    let order: MarketOrder
    @State private var amount: String
    @State private var chosen: String?
    @State private var more = false
    @FocusState private var typing: Bool
    @ObservedObject private var mints = PaymentMints.shared
    private var mint: String { chosen ?? (order.testPriced ? mints.play : mints.preferred) }
    init(order: MarketOrder) {
        self.order = order
        _amount = State(initialValue: order.payment?.amount ?? order.askSats.map(String.init) ?? "")
        _chosen = State(initialValue: order.payment?.mint)
    }
    private var value: UInt64? { guard let value = UInt64(amount), value > 0, value <= 1_000_000_000_000 else { return nil }; return value }
    private var changing: Bool { order.payment != nil }
    private var payer: String { let name = store.snapshot.people[order.buyer]?.displayName ?? ""; return name.isEmpty ? (order.deliveryRequest == nil ? "The buyer" : "The customer") : name }
    private var estimate: String? {
        guard let value, !NativeWalletUnits.isTest(mint), let rate = store.snapshot.satsDisplayPrice else { return nil }
        return NativeMoney.display(sats: value, currency: rate.currency, testOnly: false, rate: rate.amount, rateCurrency: rate.currency, stale: rate.stale)
    }
    var body: some View {
        MarketNavigationContainer {
            Form {
                Section {
                    if !order.items.isEmpty, order.items.allSatisfy({ !$0.price.isEmpty }) { LabeledContent("Agreed price", value: order.formattedTotal) }
                    HStack {
                        TextField("Amount", text: $amount).marketDecimalKeyboard().marketFont(size: 28, weight: .semibold).accessibilityIdentifier("paymentRequestAmount").focused($typing)
                            .onChange(of: amount) { text in let digits = String(text.filter(\.isNumber).prefix(13)); if digits != text { amount = digits } }
                        Text(NativeWalletUnits.isTest(mint) ? "test sats" : "sats").foregroundStyle(MarketTheme.muted)
                    }
                    if let estimate { LabeledContent("At today’s rate", value: estimate).font(.subheadline).foregroundStyle(MarketTheme.muted) }
                    if let value, order.isMoreThanAgreed(value) { Text("This is more than the agreed price. \(payer) is warned before paying, so tell them why in messages.").font(.callout).accessibilityIdentifier("asksMore") }
                    if let value, order.isLessThanAgreed(value) { Text("This is less than the agreed price. \(payer) won’t owe you the rest.").font(.callout).accessibilityIdentifier("asksLess") }
                } footer: {
                    Text("\(payer) sees the amount and pays from their wallet. You collect the money on this order.")
                }
                if mints.isClosed(mint) { Text("\(NativeWalletUnits.mintName(mint)) takes no new money right now. Choose another service under More options, or agree on another way to pay.").font(.callout).foregroundStyle(.red) }
                MarketInlineError()
                Button(changing ? "Change the amount" : "Request payment") { request() }.buttonStyle(PrimaryButton(fullWidth: true)).disabled(value == nil || store.busy || mints.isClosed(mint))
                    .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).accessibilityIdentifier("sendPaymentRequest")
                Section {
                    DisclosureGroup("More options", isExpanded: $more) {
                        Picker("Wallet service", selection: Binding(get: { mint }, set: { chosen = $0 })) { ForEach(mints.all, id: \.self) { Text(name($0)).tag($0) } }
                        Text("This service holds the money until you spend it or move it out.").font(.caption).foregroundStyle(MarketTheme.muted)
                    }
                }
            }.formStyle(.grouped).scrollContentBackground(.hidden).background(MarketTheme.paper).marketKeyboardDismissal()
                .navigationTitle(changing ? "Change the amount" : "Request payment").marketInlineTitle().task { await mints.check() }.onAppear { if amount.isEmpty { typing = true } }.toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { dismiss() } } }
        }
    }
    static func patch(_ mint: String, _ sats: UInt64) -> [String: Any] { ["payment": ["mint": mint, "amount": String(sats), "unit": "sat", "status": "requested"]] }
    private func name(_ mint: String) -> String {
        NativeWalletUnits.isTest(mint) ? "Testnut · test money" : NativeWalletUnits.mintName(mint)
    }
    private func request() {
        guard let value else { return }
        store.updateOrder(order.id, patch: Self.patch(mint, value)) { if $0 { dismiss() } }
    }
}
