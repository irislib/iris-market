import SwiftUI

/// What a payment needs that the wallet does not have yet.
struct MoneyNeeded: Identifiable, Equatable {
    let mint: String, sats: UInt64
    var id: String { mint + "\n" + String(sats) }
}

/// Adds what one payment needs, notices when it arrives and goes back to that payment. Zero sats: any amount, for the wallet itself.
struct AddMoneyView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var wallet = NativeWalletModel()
    let needed: MoneyNeeded
    @ObservedObject private var mints = PaymentMints.shared
    @State private var amount = ""
    @State private var start: UInt64?
    @State private var asked = false
    @State private var asking = false
    @State private var copied = false
    @State private var fullWallet = false
    private var value: UInt64? { UInt64(amount).flatMap { $0 > 0 ? $0 : nil } }
    private var balance: NativeWalletBalance? { wallet.snapshot.balances.first { $0.mint == needed.mint } }
    private var isTest: Bool { balance?.testOnly == true || wallet.invoice?.isTest == true || NativeWalletUnits.isTest(needed.mint) }
    /// The balance can't tell: spent coins of a restored wallet may leave it at the same moment.
    private var arrived: Bool {
        guard let id = wallet.invoice?.id else { return false }
        return wallet.snapshot.activity.contains { $0.id == id && $0.status == "complete" }
    }
    private func money(_ sats: UInt64) -> String {
        let rate = store.snapshot.satsDisplayPrice
        return NativeMoney.display(sats: sats, currency: store.snapshot.settings.currency, testOnly: isTest, rate: rate?.amount, rateCurrency: rate?.currency, stale: rate?.stale ?? false)
    }
    var body: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if arrived {
                        Label("Money added", systemImage: "checkmark.circle.fill").font(.title2.weight(.semibold)).foregroundStyle(MarketTheme.green)
                        if needed.sats > 0 { Text("Your payment is next.").foregroundStyle(MarketTheme.muted) }
                    } else if let invoice = wallet.invoice { pay(invoice) }
                    else if let refusal = mints.refusal(needed.mint) { Text(refusal).fixedSize(horizontal: false, vertical: true) }
                    else if needed.sats > 0 && (wallet.busy || wallet.error == nil) {
                        Text(money(needed.sats)).marketFont(size: 34, weight: .semibold)
                        working("Getting your invoice…")
                    } else { choose }
                    if let error = wallet.error { Text(WalletWords.plain(error)).font(.callout).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
                    if wallet.opened && !arrived && needed.sats > 0 {
                        Button("Other ways to add money") { wallet.clear(); fullWallet = true }.marketFont(size: 14, weight: .semibold).disabled(wallet.busy)
                    }
                }.padding(24).frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
            }.background(MarketTheme.paper).marketKeyboardDismissal().foregroundStyle(MarketTheme.ink).navigationTitle("Add money").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton(label: "Cancel") { dismiss() } } }
                // Only one page can hold the wallet, so it is handed over and taken back.
                .marketPage(isPresented: $fullWallet, onDismiss: { open() }) { WalletView().marketSheetScope() }
        }
        .onAppear { open() }
        .task(id: needed.mint) { await mints.check([needed.mint]) }
        .onDisappear { wallet.clear() }
        .onChange(of: wallet.opened) { opened in
            guard opened else { return }
            let have = balance?.amount ?? 0
            // Money may have come in another way while the whole wallet was open.
            if let start, have >= start + needed.sats { dismiss() } else if start == nil { start = have; amount = needed.sats > 0 ? String(needed.sats) : "" }
        }
        // What a payment needs is known, so there is nothing to choose. The wallet takes one task at a time.
        .onChange(of: wallet.opened && !wallet.busy) { idle in
            if !wallet.opened { asked = false }
            let have = balance?.amount ?? 0
            guard idle, !asked, needed.sats > 0, mints.refusal(needed.mint) == nil, have < (start ?? have) + needed.sats else { return }
            asked = true; ask(needed.sats)
        }
        .onChange(of: store.snapshot.publicKey) { _ in dismiss() }
        .onChange(of: arrived) { value in if value { Task { try? await Task.sleep(nanoseconds: 1_200_000_000); dismiss() } } }
        .task(id: InvoicePollKey(invoice: wallet.invoice?.invoice, active: scenePhase == .active, arrived: arrived)) {
            guard scenePhase == .active, let invoice = wallet.invoice, !arrived else { return }
            var attempts = 0
            while wallet.invoice?.invoice == invoice.invoice && !arrived && !Task.isCancelled {
                let expired = invoice.expiresAt > 0 && UInt64(Date().timeIntervalSince1970) >= invoice.expiresAt
                let delaySeconds: UInt64 = attempts < 10 ? 3 : (attempts < 20 ? 6 : 12)
                try? await Task.sleep(nanoseconds: delaySeconds * 1_000_000_000)
                guard !Task.isCancelled, wallet.invoice?.invoice == invoice.invoice, !arrived else { return }
                wallet.refresh()
                attempts += 1
                if expired { return }
            }
        }
        .marketSheetFrame()
    }
    private struct InvoicePollKey: Equatable {
        let invoice: String?
        let active: Bool
        let arrived: Bool
    }
    private func open() {
        guard !wallet.opened, !wallet.busy else { return }
        let owner = store.snapshot.publicKey
        Task {
            do {
                let creds = try await store.loadWalletCredentials()
                guard store.snapshot.publicKey == owner, !wallet.opened else { return }
                wallet.open(creds)
            } catch {
                if store.snapshot.publicKey == owner { wallet.error = error.localizedDescription }
            }
        }
    }
    private func ask(_ sats: UInt64) { asking = true; wallet.topUp(mint: needed.mint, amount: sats) }
    @ViewBuilder private var choose: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(value.map(money) ?? (needed.sats > 0 ? " " : "How much?")).marketFont(size: 34, weight: .semibold)
            Text(needed.sats > 0 ? "What your payment and its fee still need." : "Choose how much to add to your wallet.").foregroundStyle(MarketTheme.muted)
        }
        VStack(alignment: .leading, spacing: 8) {
            Text(isTest ? "Amount in test sats" : "Amount in sats").font(.subheadline).foregroundStyle(MarketTheme.muted)
            TextField("Amount", text: $amount).textFieldStyle(.plain).marketDecimalKeyboard().padding(.horizontal, 16).padding(.vertical, 14)
                .background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 14)).overlay(RoundedRectangle(cornerRadius: 14).stroke(MarketTheme.line, lineWidth: 1)).accessibilityIdentifier("addMoneyAmount")
        }
        Button("Continue") { if let value { ask(value) } }
            .buttonStyle(PrimaryButton()).disabled(wallet.busy || !wallet.opened || value == nil).accessibilityIdentifier("addMoneyContinue")
        // Some mints take a while to answer.
        if wallet.busy && asking { working("Getting your invoice…") }
        Text("Next you get an invoice to pay from any bitcoin wallet that supports Lightning. " + (isTest ? "This is test money without value." : "No bitcoin yet? People sell it here: search for “bitcoin” on Home. \(NativeWalletUnits.mintName(needed.mint)) holds the balance until you spend it.")).marketFont(size: 13).foregroundStyle(MarketTheme.muted)
    }
    @ViewBuilder private func pay(_ invoice: NativeWalletInvoice) -> some View {
        Text(money(invoice.amount)).marketFont(size: 34, weight: .semibold)
        if invoice.isTest { Text("Test money arrives by itself. Don’t pay this with real bitcoin.").foregroundStyle(MarketTheme.muted) }
        else {
            Text("Scan or open this in a Lightning wallet.").foregroundStyle(MarketTheme.muted)
            MarketQRCode(text: "lightning:" + invoice.invoice, label: "Payment code", size: 240).frame(maxWidth: .infinity)
            if let url = URL(string: "lightning:" + invoice.invoice) { Button("Open wallet app") { MarketPlatform.openExternalURL(url) }.buttonStyle(PrimaryButton()) }
            Button(copied ? "Copied" : "Copy invoice") { MarketPlatform.copyPaymentToClipboard(invoice.invoice); copied = true }.buttonStyle(PrimaryButton(dark: false))
        }
        working("Waiting for the money. This page closes when it arrives.")
        if !invoice.isTest { Text("No bitcoin yet? People sell it here: search for “bitcoin” on Home.").marketFont(size: 14).foregroundStyle(MarketTheme.muted) }
    }
    private func working(_ text: String) -> some View {
        HStack(spacing: 10) { ProgressView().controlSize(.small); Text(text).marketFont(size: 14).foregroundStyle(MarketTheme.muted) }
    }
}
