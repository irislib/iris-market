import SwiftUI

/// The buyer queues one recoverable token; only the seller confirms redemption.
struct NativeOrderPaymentView: View {
    let orderID: String
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @StateObject private var wallet = NativeWalletModel()
    @State private var owner = ""
    @State private var approvedMint = ""
    @State private var approvedAmount = ""
    @State private var needed: MoneyNeeded?
    private var order: MarketOrder? { store.snapshot.orders.first { $0.id == orderID } }
    private func display(_ amount: UInt64, mint: String) -> String {
        let rate = store.snapshot.satsDisplayPrice
        return NativeMoney.display(sats: amount, currency: store.snapshot.settings.currency, testOnly: NativeWalletUnits.isTest(mint), rate: rate?.amount, rateCurrency: rate?.currency, stale: rate?.stale ?? false)
    }
    var body: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let order, let payment = order.payment, payment.status == "requested", payment.unit == "sat", let amount = UInt64(payment.amount), amount > 0 {
                        let payee = store.snapshot.people[order.seller] ?? .unnamed(order.seller)
                        UserRow(person: payee, subtitle: order.items.first?.title, size: 44)
                        Text(display(amount, mint: payment.mint)).font(.title.weight(.semibold))
                        if NativeWalletUnits.isTest(payment.mint) { Text("Test money · no bitcoin value").font(.caption) }
                        if let review = wallet.sendReview {
                            if review.feeSat > 0 { Text("Plus " + display(review.feeSat, mint: review.mintUrl) + " payment fee").foregroundStyle(MarketTheme.muted) }
                            if review.existing && wallet.error == nil { Text("You started this payment earlier. You only pay once.").foregroundStyle(MarketTheme.muted) }
                            Button(review.existing ? "Finish the payment" : "Pay " + display(review.maxTotalSat, mint: review.mintUrl)) {
                                let capturedOwner = owner, capturedMint = approvedMint, capturedAmount = approvedAmount
                                wallet.payOrder(review) { token in
                                    guard owner == capturedOwner, store.snapshot.publicKey == capturedOwner,
                                          store.snapshot.orders.first(where: { $0.id == orderID })?.payment?.mint == capturedMint, store.snapshot.orders.first(where: { $0.id == orderID })?.payment?.amount == capturedAmount else { throw WalletCredentials.Failure.invalidIdentity }
                                    try await store.sendOrderPaymentToken(orderID: orderID, token: token, expectedOwner: capturedOwner)
                                    dismiss() // The order page shows what happens next.
                                }
                            }.buttonStyle(PrimaryButton()).disabled(wallet.busy || store.snapshot.publicKey != owner || payment.mint != approvedMint || payment.amount != approvedAmount)
                        } else {
                            if let missing = wallet.missing { Button("Add money") { wallet.clear(); needed = MoneyNeeded(mint: payment.mint, sats: missing) }.buttonStyle(PrimaryButton()).disabled(wallet.busy) }
                            else if wallet.error != nil { Button("Try again") { review(payment, amount) }.buttonStyle(PrimaryButton(dark: false)).disabled(wallet.busy) }
                            else { HStack { ProgressView().controlSize(.small); Text("Checking your wallet…").foregroundStyle(MarketTheme.muted) } }
                        }
                        Text("The money goes straight to \(payee.name). Once they collect it, you can’t take it back.").font(.caption).foregroundStyle(MarketTheme.muted)
                    } else { Text("This order has no payment awaiting confirmation.") }
                    if let error = wallet.error { Text(error).foregroundStyle(.red) }
                }.padding(24).frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
            }.background(MarketTheme.paper).navigationTitle("Pay order").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton { dismiss() } } }
        }
        .onAppear { reviewNow() }
        .marketPage(item: $needed, onDismiss: { reviewNow() }) { AddMoneyView(needed: $0).marketSheetScope() }
        .onDisappear { wallet.clear() }
        .onChange(of: order?.payment?.mint) { _ in wallet.clear() }
        .onChange(of: order?.payment?.amount) { _ in wallet.clear() }
        .onChange(of: store.snapshot.publicKey) { _ in wallet.clear(); dismiss() }
        .marketSheetFrame()
    }
    private func reviewNow() {
        guard needed == nil, wallet.sendReview == nil, let payment = order?.payment, payment.status == "requested", payment.unit == "sat", let amount = UInt64(payment.amount), amount > 0 else { return }
        review(payment, amount)
    }
    private func review(_ payment: MarketOrderPayment, _ amount: UInt64) {
        do {
            owner = store.snapshot.publicKey; approvedMint = payment.mint; approvedAmount = payment.amount
            wallet.reviewOrder(material: try store.walletCredentials(), mint: payment.mint, amount: amount, requestID: NativeOrderPaymentIdentity.request(orderID: orderID, mint: payment.mint, amount: payment.amount))
        } catch { wallet.error = error.localizedDescription }
    }
}
