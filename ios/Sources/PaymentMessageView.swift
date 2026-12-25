import SwiftUI

/// A parsed bearer payment is unverified until the recipient explicitly checks it in a wallet.
struct PaymentMessageView: View {
    @EnvironmentObject private var store: MarketStore
    let payment: CashuPayment
    let mine: Bool
    /// The seller of a cancelled order sent this back.
    var refund = false
    private var displayAmount: String {
        guard ["sat", "sats"].contains(payment.unit.lowercased()), let amount = UInt64(payment.amount) else { return payment.formattedAmount }
        let rate = store.snapshot.satsDisplayPrice
        return NativeMoney.display(sats: amount, currency: store.snapshot.settings.currency, testOnly: payment.isTestMoney, rate: rate?.amount, rateCurrency: rate?.currency, stale: rate?.stale ?? false)
    }
    @State private var copied = false
    @State private var wallet = false
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Image(systemName: "wallet.pass.fill").marketFont(size: 25)
            Text(displayAmount).marketFont(size: 24, weight: .semibold)
            if displayAmount != payment.formattedAmount { Text(payment.formattedAmount).marketFont(size: 12).foregroundStyle(MarketTheme.muted) }
            Text(payment.mintLabel).marketFont(size: 13).foregroundStyle(MarketTheme.muted)
            if payment.isTestMoney { Text("Test money · no bitcoin value").marketFont(size: 12).foregroundStyle(MarketTheme.muted) }
            Text(payment.state(mine: mine, refund: refund)).marketFont(size: 12).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("paymentState")
            // A used code is history: there is nothing left in it to open or copy.
            if !payment.used && !mine { Button { wallet = true } label: { Label("Open in wallet", systemImage: "wallet.pass.fill") }.marketFont(size: 13, weight: .medium) }
            if !payment.used { Button { MarketPlatform.copyPaymentToClipboard(payment.token); copied = true } label: { Label(copied ? "Copied" : "Copy payment code", systemImage: "doc.on.doc") }.marketFont(size: 13, weight: .medium) }
        }.frame(maxWidth: 260, alignment: .leading)
            .marketPage(isPresented: $wallet) { WalletView(incomingToken: payment.token).marketSheetScope() }
            .task(id: copied) { if copied { try? await Task.sleep(nanoseconds: 2_500_000_000); if !Task.isCancelled { copied = false } } }
    }
}
