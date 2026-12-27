import SwiftUI

/// The buyer pays the seller directly, or the seller of a cancelled order sends the money back.
struct NativeOrderPaymentView: View {
    let orderID: String
    /// Pressed to finish a payment that was cut off. Its amount and fee were seen when it was started, so it takes no second press.
    let finish: Bool
    @State private var finished = false
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @StateObject private var wallet = NativeWalletModel()
    @State private var owner = ""
    @State private var approvedMint = ""
    @State private var approvedAmount = ""
    @State private var needed: MoneyNeeded?
    @State private var wanted = false
    /// The amount that stood here before they changed it.
    @State private var changedFrom: UInt64?
    private var order: MarketOrder? { store.snapshot.orders.first { $0.id == orderID } }
    private var returning: Bool { order?.returnsMoney(store.snapshot.publicKey) ?? false }
    /// What this person pays or sends back now, if anything.
    private var due: (payment: MarketOrderPayment, amount: UInt64)? { order?.due(store.snapshot.publicKey) }
    private func display(_ amount: UInt64, mint: String) -> String {
        let rate = store.snapshot.satsDisplayPrice
        return NativeMoney.display(sats: amount, currency: store.snapshot.settings.currency, testOnly: NativeWalletUnits.isTest(mint), rate: rate?.amount, rateCurrency: rate?.currency, stale: rate?.stale ?? false)
    }
    var body: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if let order, let (payment, paid) = due {
                        let to = returning ? order.buyer : order.seller, payee = store.snapshot.people[to] ?? .unnamed(to)
                        let amount = wallet.sendReview?.amountSat ?? paid
                        UserRow(person: payee, subtitle: order.items.map(\.title).joined(separator: ", "), size: 44)
                        Text(display(amount, mint: payment.mint)).font(.title.weight(.semibold))
                        if let changedFrom, changedFrom != paid { Text("They just changed the amount from \(display(changedFrom, mint: payment.mint)) to \(display(paid, mint: payment.mint)).").foregroundStyle(MarketTheme.ink).accessibilityIdentifier("payChanged") }
                        if let agreed = order.agreedSats { Text("This order comes to \(display(agreed, mint: payment.mint)). You are asked for more than that.").foregroundStyle(.red).accessibilityIdentifier("payAgreed") }
                        if amount < paid { Text("They paid \(display(paid, mint: payment.mint)). Payment fees take the rest.").foregroundStyle(MarketTheme.muted).accessibilityIdentifier("refundLess") }
                        if NativeWalletUnits.isTest(payment.mint) { Text("Test money · no bitcoin value").font(.caption) }
                        if let review = wallet.sendReview {
                            if review.feeSat > 0 { Text("Plus " + display(review.feeSat, mint: review.mintUrl) + " payment fee").foregroundStyle(MarketTheme.muted) }
                            if review.existing && wallet.error == nil { Text("You started this payment earlier. You only pay once.").foregroundStyle(MarketTheme.muted) }
                            Button(review.existing ? "Finish the payment" : returning ? "Send back " + display(amount, mint: review.mintUrl) : "Pay " + display(review.maxTotalSat, mint: review.mintUrl)) {
                                pay(review)
                            }.buttonStyle(PrimaryButton()).disabled(wallet.busy || store.snapshot.publicKey != owner || payment.mint != approvedMint || payment.amount != approvedAmount)
                        } else {
                            if let missing = wallet.missing { Text("You need \(display(missing, mint: payment.mint)) more, payment fee included.\(returning ? " If you collected their payment on another device, send it back from there." : "")").accessibilityIdentifier("payMissing"); if wallet.usedElsewhere { Text(WalletWords.elsewhereUsed).foregroundStyle(MarketTheme.muted) }; Button("Add money") { wallet.clear(); needed = MoneyNeeded(mint: payment.mint, sats: missing) }.buttonStyle(PrimaryButton()).disabled(wallet.busy) }
                            else if wallet.error != nil { Button("Try again") { review(payment, paid) }.buttonStyle(PrimaryButton(dark: false)).disabled(wallet.busy) }
                            else { HStack { ProgressView().controlSize(.small); Text("Checking your wallet…").foregroundStyle(MarketTheme.muted) } }
                        }
                        Text(returning ? "The money goes straight back to \(payee.displayName). They collect it on their order." : "The money goes straight to \(payee.displayName). Until they collect it, you can take it back.").font(.caption).foregroundStyle(MarketTheme.muted)
                    } else { Text("There is nothing to pay on this order now.") }
                    if let error = wallet.error, wallet.missing == nil { Text(WalletWords.plain(error)).foregroundStyle(.red) }
                }.padding(24).frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
            }.background(MarketTheme.paper).navigationTitle(returning ? "Send money back" : "Pay order").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton { dismiss() } } }
        }
        .onAppear { reviewNow(); wanted = order?.takesPayment ?? false }
        // Paid on another device meanwhile, or no longer wanted: the order page says so.
        .onChange(of: wanted && order?.takesPayment != true && !wallet.busy) { over in if over, needed == nil { dismiss() } }
        .onChange(of: wallet.sendReview?.existing == true && !wallet.busy) { ready in
            guard ready, finish, !finished, wallet.error == nil, let review = wallet.sendReview else { return }
            finished = true; pay(review)
        }
        .marketPage(item: $needed, onDismiss: { reviewNow() }) { AddMoneyView(needed: $0).marketSheetScope() }
        .onDisappear { wallet.clear() }
        .onChange(of: order?.payment?.mint) { _ in wallet.clear(); reviewNow() }
        .onChange(of: order?.payment?.amount) { _ in changedFrom = UInt64(approvedAmount); wallet.clear(); reviewNow() }
        .onChange(of: store.snapshot.publicKey) { _ in wallet.clear(); dismiss() }
        .marketSheetFrame()
    }
    private func pay(_ review: NativeWalletSendReview) {
        // The page may be closed while the money is on its way.
        let store = store, owner = owner, mint = approvedMint, amount = approvedAmount, close = dismiss
        wallet.stopped = { store.paymentStopped($0, over: $1) }
        wallet.payOrder(review, started: { try await store.paymentStarted(orderID: orderID, requestID: review.requestId, expectedOwner: owner) }) { token in
            let asked = store.snapshot.orders.first { $0.id == orderID }?.payment
            guard asked?.mint == mint, asked?.amount == amount else { throw NativeWalletProblem(message: "This order changed before your payment reached them. The money is still yours.") }
            try await store.sendOrderPaymentToken(orderID: orderID, token: token, expectedOwner: owner)
            close() // The order page shows what happens next.
        }
    }
    private func reviewNow() {
        guard needed == nil, wallet.sendReview == nil, let (payment, amount) = due else { return }
        review(payment, amount)
    }
    private func review(_ payment: MarketOrderPayment, _ amount: UInt64) {
        let currentOwner = store.snapshot.publicKey
        let isReturning = returning
        let round = order?.takenBack ?? 0, earlier = order?.unsent?.map(\.requestId) ?? []
        wallet.stopped = { store.paymentStopped($0, over: $1) }
        owner = currentOwner; approvedMint = payment.mint; approvedAmount = payment.amount
        Task {
            do {
                let creds = try await store.loadWalletCredentials()
                guard store.snapshot.publicKey == currentOwner, approvedMint == payment.mint, approvedAmount == payment.amount else { return }
                wallet.reviewOrder(material: creds, mint: payment.mint, amount: amount,
                    requestID: NativeOrderPaymentIdentity.request(orderID: orderID, mint: payment.mint, amount: payment.amount, returning: isReturning, round: round), returning: isReturning, earlier: earlier)
            } catch {
                if store.snapshot.publicKey == currentOwner { wallet.error = error.localizedDescription }
            }
        }
    }
}
