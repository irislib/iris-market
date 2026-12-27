import SwiftUI

/// Opens by itself: what somebody has, adding and sending it, and what happened to it.
struct WalletView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    let incomingToken: String?
    init(incomingToken: String? = nil) { self.incomingToken = incomingToken }
    var body: some View {
        // A session per profile, so nobody's money ever shows under another name.
        WalletPage(incomingToken: incomingToken).id(store.snapshot.publicKey)
            .onChange(of: store.snapshot.publicKey) { _ in dismiss() }
    }
}

private struct WalletPage: View {
    private enum Step { case home, send, code, receive }
    private enum Scan: String, Identifiable { case invoice, code; var id: String { rawValue } }

    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var wallet = NativeWalletModel()
    let incomingToken: String?

    @State private var step: Step
    /// There is no wallet here yet. It is made when money first comes in.
    @State private var untouched = false
    /// The other device of this person: whether they said what became of it, and whether its money is being looked for.
    @State private var answeredLost = false
    @State private var bringing = false
    @State private var lost = false
    @State private var slow = false
    @State private var checked = false
    /// What was on screen while another page holds the wallet.
    @State private var kept: NativeWalletSnapshot?
    @State private var adding: MoneyNeeded?

    @State private var chosenKeeper: String?
    @ObservedObject private var mints = PaymentMints.shared
    @State private var wordsCoverMoney = false
    @State private var askForBackup = false
    private var keeper: String { chosenKeeper ?? mints.preferred }
    @State private var payFrom: String?
    @State private var invoice = ""
    /// The whole invoice in what was pasted, and the last one whose fee was looked up, with where it is paid from.
    @State private var bill: String?
    @State private var priced = ""
    @State private var amount = ""
    @State private var sendRequestID = UUID().uuidString
    @State private var sendReviewedFrom = ""
    @State private var copied = false
    @State private var paymentCodePicture: String?
    @State private var paymentCodeSource: String?
    @State private var startingWallet = false
    @State private var loadingRestoreFile = false

    @State private var incoming: String
    /// The whole code in what was pasted, and the last one that was tried by itself.
    @State private var whole: String?
    @State private var taken = ""
    @State private var scanning: Scan?

    @State private var takingBack: NativeWalletActivity?
    @State private var shown = 8

    @State private var details = false
    @State private var saving = false
    @State private var restoring = false
    @State private var backupPassword = ""
    @State private var backupRepeat = ""
    @FocusState private var typingPassword: Bool
    @FocusState private var typingAmount: Bool
    @State private var restorePassword = ""
    @State private var restoreEnvelope = ""
    @State private var stoppedOriginal = false
    @State private var chooseRestore = false
    @State private var restoreFromBrowser = false
    @State private var exportBackup = false

    init(incomingToken: String?) {
        self.incomingToken = incomingToken
        _incoming = State(initialValue: incomingToken ?? "")
        _whole = State(initialValue: incomingToken.flatMap { paymentCodeIn(text: $0) })
        _step = State(initialValue: incomingToken == nil ? .home : .receive)
    }

    private var snapshot: NativeWalletSnapshot { wallet.opened ? wallet.snapshot : kept ?? wallet.snapshot }
    private var money: [WalletWords.Money] { snapshot.balances.map { .init(mint: $0.mint, sats: $0.amount, test: $0.testOnly == true || NativeWalletUnits.isTest($0.mint)) } }
    private var sources: [WalletWords.Money] { WalletWords.sources(money, test: step == .code) }
    private var payer: String { WalletWords.payer(sources, chosen: payFrom ?? keeper) }
    private var ready: Bool { wallet.opened && !wallet.busy }
    private var amountValue: UInt64? { guard !amount.isEmpty, amount.allSatisfy(\.isNumber), let value = UInt64(amount), value > 0 else { return nil }; return value }
    private var keepers: [String] { Array(Set(mints.all + snapshot.balances.map(\.mint))).sorted() }

    var body: some View { prompts.marketSheetFrame() }

    // MARK: Page

    private var page: some View {
        MarketNavigationContainer {
            ScrollViewReader { scroll in ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    if store.demo { Text("Switch to your live profile to use a wallet.").foregroundStyle(MarketTheme.muted) }
                    else if step == .receive { checkFirst; receive }
                    else if !wallet.opened, !untouched, let error = wallet.error { failed(error) }
                    else if !wallet.opened && !untouched && kept == nil { if slow { Text("Opening your wallet…").foregroundStyle(MarketTheme.muted) } }
                    else {
                        switch step {
                        case .send: send; problem
                        case .code: code; problem
                        default: home
                        }
                    }
                }.padding(24).frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity).id("top")
            }
            .onChange(of: step) { _ in scroll.scrollTo("top", anchor: .top) }
            .onChange(of: wallet.notice) { if $0 != nil { withAnimation { scroll.scrollTo("top", anchor: .top) } } }
            // The keyboard would hide what comes after the password.
            .marketKeyboardShown { if typingPassword { withAnimation { scroll.scrollTo("restore", anchor: .top) } } }
            .refreshable { if ready && step == .home { wallet.refresh() } }
            .background(MarketTheme.paper).foregroundStyle(MarketTheme.ink).marketKeyboardDismissal()
            .navigationTitle(step == .home ? "Wallet" : step == .receive ? "Receive" : step == .send ? "Send" : "Payment code").marketInlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if step == .home { MarketDoneButton { dismiss() } }
                    else { Button(step == .code && wallet.token != nil ? "Done" : "Cancel") { go(.home) } }
                }
                #if os(macOS)
                ToolbarItem(placement: .primaryAction) { if step == .home && wallet.opened { Button { wallet.refresh() } label: { Label("Refresh", systemImage: "arrow.clockwise") }.disabled(wallet.busy) } }
                #endif
            }
            .marketPage(item: $adding, onDismiss: start) { AddMoneyView(needed: $0).marketSheetScope() }
            }
        }
    }
    /// Money is on its way here, or in a code that somebody may collect.
    private var moving: Bool { step == .home && snapshot.activity.contains { ["top_up", "token_send"].contains($0.kind) && $0.status == "pending" } }
    private var shownCode: String? { step == .code ? wallet.token?.operationId : nil }
    private var codeCollected: Bool { shownCode != nil && snapshot.activity.contains { $0.operationId == shownCode && $0.kind == "token_send" && $0.status == "complete" } }
    private var sessionTasks: some View {
        page
            .task(id: money.filter { $0.sats > 0 }.map(\.mint)) { await mints.check(money.filter { $0.sats > 0 }.map(\.mint)) }
            .onAppear { wallet.found = { store.foundMoney($0, came: $1) }; wallet.collecting = { store.collectingMoney($0) }; if let incomingToken, step == .receive { setIncoming(incomingToken) }; start() }
            .task(id: waiting) { goOn() }
            .task(id: store.snapshot.publicKey) { askForBackup = store.asksForBackup; wordsCoverMoney = (try? await store.loadRecoveryWords())??.money == true }
            .task(id: moving && scenePhase == .active) {
                guard moving, scenePhase == .active else { return }
                for _ in 0..<WalletWords.looks { do { try await Task.sleep(nanoseconds: WalletWords.lookAgain) } catch { return }; await wallet.look() }
            }
            // Somebody scans the code from this screen, so it notices soon.
            .task(id: scenePhase == .active ? shownCode : nil) {
                guard scenePhase == .active, shownCode != nil else { return }
                for _ in 0..<WalletWords.codeLooks where !codeCollected { do { try await Task.sleep(nanoseconds: WalletWords.codeLookAgain) } catch { return }; await wallet.look() }
            }
            .task { try? await Task.sleep(nanoseconds: 700_000_000); if !Task.isCancelled { slow = true } }
            .task(id: wallet.token?.token) {
                guard let raw = wallet.token?.token else {
                    paymentCodePicture = nil
                    paymentCodeSource = nil
                    return
                }
                if paymentCodeSource == raw, paymentCodePicture != nil { return }
                let picture = await Task.detached(priority: .userInitiated) {
                    shortPaymentCode(code: raw)
                }.value
                guard !Task.isCancelled, wallet.token?.token == raw else { return }
                paymentCodeSource = raw
                paymentCodePicture = picture
            }
    }
    private var session: some View {
        sessionTasks
            .onDisappear { forget(); backupPassword = ""; backupRepeat = ""; restorePassword = ""; restoreEnvelope = ""; if adding == nil { kept = nil }; wallet.clear() }
            .onChange(of: store.ready) { if $0 { start() } }
            .onChange(of: scenePhase) { phase in
                if phase != .active { wallet.token = nil; forget() }
                else if let incomingToken, step == .receive, incoming.isEmpty, !wallet.busy { setIncoming(incomingToken) }
            }
            .onChange(of: ready) { if $0 { settled() } }
            // Nothing is left in a code that was already used.
            .onChange(of: wallet.error) { if step == .receive, $0 == WalletWords.goneText { incoming = ""; whole = nil } }
            .onChange(of: wallet.notice) { value in
                // Something was finished, so the wallet shows what it changed.
                guard value != nil else { return }
                if step == .receive { forget() } else if step == .send { invoice = "" }
                step = .home; details = false; saving = false; restoring = false
            }
            .onChange(of: wallet.token?.operationId) { id in
                copied = false
                if id != nil { amount = ""; step = .code } else if step == .code { step = .home }
            }
            .onChange(of: wallet.encryptedBackup) { value in if value != nil { exportBackup = true } }
            .onChange(of: invoice) { bill = invoiceIn(text: $0); wallet.lightningReview = nil }
            .onChange(of: amount) { _ in wallet.sendReview = nil; sendRequestID = UUID().uuidString }
            .onChange(of: saving) { _ in backupPassword = ""; backupRepeat = "" }
            .onChange(of: restoring) { _ in restorePassword = "" }
            .onChange(of: payFrom) { _ in wallet.sendReview = nil; wallet.lightningReview = nil }
    }
    private var prompts: some View {
        session
            .alert("Take this money back?", isPresented: Binding(get: { takingBack != nil }, set: { if !$0 { takingBack = nil } })) {
                Button("Take back") { if let item = takingBack { wallet.reclaim(item) }; takingBack = nil }
                Button("Cancel", role: .cancel) { takingBack = nil }
            } message: { Text("This works only while nobody has used the code. The code then stops working. Money locked for an order can’t come back this way.") }
            .fileExporter(isPresented: $exportBackup, document: WalletBackupDocument(text: wallet.encryptedBackup ?? ""), contentType: .json, defaultFilename: WalletWords.backupName(store.snapshot.people[store.snapshot.publicKey]?.displayName ?? "")) { result in
                if case .failure = result { wallet.error = "The backup could not be saved." } else { wallet.notice = "Backup saved." }
                wallet.encryptedBackup = nil
            }
            .fileImporter(isPresented: $chooseRestore, allowedContentTypes: [.json]) { result in
                guard !loadingRestoreFile else { return }
                let expectedOwner = store.snapshot.publicKey
                loadingRestoreFile = true
                Task {
                    defer { loadingRestoreFile = false }
                    do {
                        let url = try result.get()
                        let loaded: (String, Bool) = try await Task.detached(priority: .userInitiated) {
                            let access = url.startAccessingSecurityScopedResource()
                            defer { if access { url.stopAccessingSecurityScopedResource() } }
                            guard (try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? Int.max) <= 64 * 1024 * 1024 else { throw CocoaError(.fileReadTooLarge) }
                            let envelope = try String(contentsOf: url, encoding: .utf8)
                            let fromBrowser = isBrowserWalletBackup(backup: envelope)
                            return (envelope, fromBrowser)
                        }.value
                        guard store.snapshot.publicKey == expectedOwner else { return }
                        restoreEnvelope = loaded.0
                        restoreFromBrowser = loaded.1
                        wallet.error = nil
                    } catch {
                        if store.snapshot.publicKey == expectedOwner {
                            wallet.error = "Choose a wallet backup file under 64 MB."
                        }
                    }
                }
            }
            .sheet(item: $scanning) { kind in
                MarketQRScanner(kind: kind == .invoice ? .invoice : .token) { value in
                    if kind == .invoice { invoice = value } else { setIncoming(value) }
                }.marketSheetScope()
            }
    }

    // MARK: Session

    /// Opening reads this device only. It happens again after another page gives the wallet back.
    private func start() {
        guard !store.demo, store.ready, !wallet.opened, !wallet.busy, !startingWallet, adding == nil else { return }
        wallet.error = nil; checked = false; startingWallet = true
        let owner = store.snapshot.publicKey
        Task {
            defer { startingWallet = false }
            do {
                let exists = try await store.checkHasWallet()
                guard store.snapshot.publicKey == owner, !wallet.opened, adding == nil else { return }
                untouched = !exists
                if untouched { kept = nil }
                else {
                    let creds = try await store.loadWalletCredentials()
                    guard store.snapshot.publicKey == owner, !wallet.opened, adding == nil else { return }
                    wallet.open(creds)
                }
            } catch {
                if store.snapshot.publicKey == owner { wallet.error = error.localizedDescription }
            }
        }
    }
    /// The wallet is open and nothing is running.
    private func settled() {
        untouched = false; kept = nil
        // After a wrong password the chosen file is still there for another try.
        if wallet.error == nil { restoreEnvelope = "" }
        guard !checked else { return }
        checked = true
        // A code that waits goes first, and a restored wallet waits until its owner says the old one is no longer used.
        if !(step == .receive && whole != nil), !wallet.snapshot.reviewRequired { wallet.refresh() }
    }
    /// Everything that a pasted code or invoice waits for.
    private var waiting: [String] { ["\(step)", whole ?? "", taken, bill ?? "", priced, payer, "\(wallet.busy) \(wallet.opened) \(untouched) \(wallet.error == nil)"] }
    /// Whoever pastes or scans a whole code wants the money, not another button. An invoice shows its fee at once. Each is tried once by itself.
    private func goOn() {
        guard !store.demo, !wallet.busy, adding == nil else { return }
        if step == .receive, let whole, taken != whole, wallet.opened || untouched || wallet.error != nil {
            taken = whole; checked = true
            let mine = Set(mints.all + wallet.snapshot.balances.map(\.mint)), store = store
            wallet.take(whole, uses: mine.contains) { try await store.loadWalletCredentials() }
        } else if step == .send, let bill, wallet.opened, !snapshot.reviewRequired, !sources.isEmpty, !isTest(payer) || payer == mints.all.first, priced != payer + bill {
            priced = payer + bill; wallet.lightningReview = nil; wallet.reviewLightning(mint: payer, invoice: bill)
        }
    }
    private func go(_ next: Step) {
        wallet.clearActionFeedback(); wallet.error = nil; wallet.missing = nil
        wallet.sendReview = nil; wallet.lightningReview = nil; wallet.token = nil
        forget(); priced = ""; step = next
    }
    private func forget() { setIncoming("") }
    private func setIncoming(_ value: String) { whole = paymentCodeIn(text: value); incoming = whole ?? value; taken = ""; wallet.clearTokenReview() }
    /// Only one page can hold the wallet, so it is handed over and taken back.
    private func add(_ needed: MoneyNeeded) { kept = wallet.opened ? wallet.snapshot : kept; wallet.error = nil; wallet.missing = nil; wallet.clear(); adding = needed }

    // MARK: Words and small parts

    private func isTest(_ mint: String, _ flag: Bool? = nil) -> Bool { flag == true || NativeWalletUnits.isTest(mint) }
    private func text(_ sats: UInt64, _ mint: String, test: Bool? = nil) -> String {
        let rate = store.snapshot.satsDisplayPrice
        return NativeMoney.display(sats: sats, currency: store.snapshot.settings.currency, testOnly: isTest(mint, test), rate: rate?.amount, rateCurrency: rate?.currency, stale: rate?.stale ?? false)
    }
    private func exact(_ sats: UInt64, _ mint: String, test: Bool? = nil) -> String { NativeMoney.sats(sats, test: isTest(mint, test)) }
    private func small(_ value: String) -> some View { Text(value).marketFont(size: 13).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true) }
    private func quiet(_ title: String, symbol: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 7) { if let symbol { Image(systemName: symbol) }; Text(title).multilineTextAlignment(.leading) }
                .marketFont(size: 15, weight: .semibold).foregroundStyle(MarketTheme.action).padding(.vertical, 6).contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
    private func card<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 14, content: content).padding(18).frame(maxWidth: .infinity, alignment: .leading)
            .background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20)).overlay { RoundedRectangle(cornerRadius: 20).stroke(MarketTheme.line, lineWidth: 1) }
    }
    @ViewBuilder private var problem: some View {
        if let error = wallet.error {
            if let missing = wallet.missing {
                small("You need \(NativeWalletUnits.amount(missing, mint: payer)) more, payment fee included.")
                if wallet.usedElsewhere { small(WalletWords.elsewhereUsed) }
                Button("Add money") { add(MoneyNeeded(mint: payer, sats: missing)) }.buttonStyle(PrimaryButton(dark: false)).disabled(wallet.busy)
            } else { Text(WalletWords.plain(error)).marketFont(size: 15).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
        } else if wallet.busy && step != .home { small("Working…") }
    }
    private func failed(_ error: String) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            Text(error == WalletWords.failed ? "Your wallet could not open. Nothing in it has changed." : error).fixedSize(horizontal: false, vertical: true)
            Button("Try again") { start() }.buttonStyle(PrimaryButton()).accessibilityIdentifier("walletTryAgain")
        }
    }
    @ViewBuilder private var checkFirst: some View {
        if snapshot.reviewRequired {
            card {
                Text("Check this wallet first").marketFont(size: 17, weight: .semibold)
                small("You restored it from a backup. Check once that its money is still there, then you can spend it. Don’t use the old wallet again.")
                Button("Check now") { wallet.refresh() }.buttonStyle(PrimaryButton()).disabled(!ready)
            }
        }
    }

    // MARK: Home

    @ViewBuilder private var home: some View {
        if let notice = wallet.notice {
            Label { Text(WalletWords.plain(notice)).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: notice == WalletWords.used ? "exclamationmark.circle.fill" : "checkmark.circle.fill") }
                .marketFont(size: 15, weight: .medium).padding(16).frame(maxWidth: .infinity, alignment: .leading)
                .background(MarketTheme.mint, in: RoundedRectangle(cornerRadius: 16)).accessibilityIdentifier("walletNotice")
        }
        balance
        if store.asksForLostDevice && !answeredLost { lostDevice(asking: true) }
        if wordsCoverMoney && askForBackup && money.contains(where: { $0.sats > 0 }) { ProfileBackupReminderCard { askForBackup = store.asksForBackup } }
        ForEach(mints.notices(money.filter { $0.sats > 0 }.map(\.mint)), id: \.self) { text in
            Text(text).marketFont(size: 14).fixedSize(horizontal: false, vertical: true).padding(16).frame(maxWidth: .infinity, alignment: .leading)
                .background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 16)).accessibilityIdentifier("walletClosingNotice")
        }
        if !details { problem }
        checkFirst
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                Button("Add money") { add(MoneyNeeded(mint: keeper, sats: 0)) }.buttonStyle(PrimaryButton()).accessibilityIdentifier("walletAddMoney")
                Button("Send") { go(.send) }.buttonStyle(PrimaryButton(dark: false)).accessibilityIdentifier("walletSend")
            }
            quiet("Got a payment code? Paste or scan it", symbol: "qrcode.viewfinder") { go(.receive) }.accessibilityIdentifier("walletReceive")
            if !store.hasRecoveryWords, untouched || wallet.opened && wallet.snapshot.unused {
                quiet("Have a wallet backup? Restore it first", symbol: "arrow.counterclockwise") { withAnimation { details = true; restoring = true } }
                small(WalletWords.elsewhere)
            }
        }
        if snapshot.warningCount > 0 {
            VStack(alignment: .leading, spacing: 4) {
                small("Some of your money could not be checked just now. It is still saved here.")
                quiet("Refresh") { wallet.refresh() }.disabled(!ready)
            }
        }
        activity
        more
    }
    private var balance: some View {
        let total = WalletWords.totals(money), rate = store.snapshot.satsDisplayPrice
        // How old the rate is belongs in the small line.
        let big = NativeMoney.display(sats: total.real, currency: store.snapshot.settings.currency, testOnly: false, rate: rate?.amount, rateCurrency: rate?.currency)
        let sats = NativeMoney.sats(total.real)
        return HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 6) {
                if total.real > 0 {
                    Text(big).marketFont(size: 44, weight: .semibold).lineLimit(1).minimumScaleFactor(0.5).accessibilityIdentifier("walletBalance")
                    if big != sats { Text(sats + (rate?.stale == true ? " · older rate" : "")).marketFont(size: 15).foregroundStyle(MarketTheme.muted) }
                } else {
                    Text("No money yet").marketFont(size: 34, weight: .semibold).accessibilityIdentifier("walletBalance")
                    Text("Add money to pay for orders. What you earn lands here too.").marketFont(size: 15).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                }
                if total.test > 0 { small("Test money: " + NativeMoney.sats(total.test, test: true)).accessibilityIdentifier("walletTestMoney") }
            }
            Spacer(minLength: 0)
            if wallet.busy { ProgressView().controlSize(.small).accessibilityLabel("Checking your money").padding(.top, 14) }
        }
    }
    @ViewBuilder private var activity: some View {
        if !snapshot.activity.isEmpty {
            LazyVStack(alignment: .leading, spacing: 18) {
                Text("Activity").marketFont(size: 20, weight: .semibold)
                ForEach(snapshot.activity.prefix(shown)) { row($0) }
                if snapshot.activity.count > shown { quiet("Show more") { shown += 40 } }
            }
        }
    }
    private func row(_ item: NativeWalletActivity) -> some View {
        let entry = WalletWords.entry(kind: item.kind, status: item.status)
        let amount = item.back ?? item.amount
        let value = text(amount, item.mint, test: item.testOnly), sats = exact(amount, item.mint, test: item.testOnly)
        let note = entry.note ?? (amount < item.amount ? "You sent " + exact(item.amount, item.mint, test: item.testOnly) + ". Fees took the rest." : nil)
        let fee = entry.direction < 0 ? item.fee.flatMap { $0 > 0 ? "Fee " + exact($0, item.mint, test: item.testOnly) : nil } : nil
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(entry.title).marketFont(size: 16, weight: .medium)
                    if let note { small(note) }
                    small([date(item.createdAt), fee].compactMap { $0 }.joined(separator: " · "))
                }
                Spacer(minLength: 0)
                VStack(alignment: .trailing, spacing: 3) {
                    Text((entry.direction > 0 ? "+" : entry.direction < 0 ? "−" : "") + value).marketFont(size: 16, weight: .medium).foregroundStyle(entry.direction == 0 ? MarketTheme.muted : MarketTheme.ink)
                    if value != sats { small(sats) }
                }
            }.accessibilityElement(children: .combine)
            if item.kind == "token_send", item.status == "pending", let id = item.operationId {
                HStack(spacing: 22) {
                    quiet("Show code again") { copied = false; wallet.showToken(id) }.disabled(snapshot.reviewRequired)
                    quiet("Take back") { takingBack = item }
                }.disabled(!ready)
            }
        }
    }
    private func date(_ seconds: UInt64) -> String? {
        guard seconds > 0 else { return nil }
        let date = Date(timeIntervalSince1970: Double(seconds))
        return Calendar.current.isDate(date, equalTo: Date(), toGranularity: .year) ? date.formatted(.dateTime.day().month().hour().minute()) : date.formatted(.dateTime.day().month().year())
    }

    // MARK: Send

    @ViewBuilder private var send: some View {
        if sources.isEmpty && snapshot.activity.isEmpty { nothingToSend }
        else {
            checkFirst
            if bill == nil {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Paste or scan a Lightning invoice").marketFont(size: 17, weight: .semibold)
                    TextField("Lightning invoice", text: $invoice, axis: .vertical).lineLimit(2...4).marketFont(size: 14, design: .monospaced).marketField()
                        .marketNoAutocapitalization().autocorrectionDisabled().accessibilityLabel("Lightning invoice").accessibilityIdentifier("walletInvoice")
                    HStack(spacing: 22) {
                        MarketPasteButton { invoice = $0 }
                        quiet("Scan", symbol: "qrcode.viewfinder") { scanning = .invoice }
                    }
                    small(invoice.isEmpty ? "You see the amount and the fee before you pay." : "This is not a whole Lightning invoice. Those start with “lnbc”. Check that you copied all of it.")
                }
            }
            if let review = wallet.lightningReview {
                card {
                    line("Amount", review.amountSat, review.mintUrl)
                    line("Fee, at most", review.feeSat, review.mintUrl)
                    line("Total, at most", review.maxTotalSat, review.mintUrl, total: true)
                }
                if review.state == "paid" { Text("This invoice was already paid.").marketFont(size: 15, weight: .medium) }
                else {
                    if review.state == "pending" { small("You already started this payment. Checking it never pays twice.") }
                    Button(review.state == "pending" ? "Check this payment" : "Pay") { wallet.payLightning(review) }.buttonStyle(PrimaryButton()).disabled(!ready || snapshot.reviewRequired).accessibilityIdentifier("walletPay")
                }
            }
            from
            if wallet.lightningReview == nil {
                if bill != nil && wallet.error != nil { Button("Try again") { priced = "" }.buttonStyle(PrimaryButton()).disabled(!ready || snapshot.reviewRequired || sources.isEmpty).accessibilityIdentifier("walletReviewInvoice") }
                if sources.isEmpty { small(WalletWords.totals(money).test > 0 ? "You only have test money, which can’t pay a real invoice." : "There is no money to send right now.") }
            }
            if bill != nil { quiet("Use another invoice") { wallet.error = nil; wallet.missing = nil; invoice = "" }.disabled(wallet.busy).accessibilityIdentifier("walletOtherInvoice") }
            quiet("Send as a payment code instead") { go(.code) }.accessibilityIdentifier("walletSendCode")
        }
    }
    @ViewBuilder private var code: some View {
        if let token = wallet.token { codeReady(token) }
        else if sources.isEmpty && snapshot.activity.isEmpty { nothingToSend }
        else {
            checkFirst
            VStack(alignment: .leading, spacing: 10) {
                Text("How much?").marketFont(size: 17, weight: .semibold)
                TextField(isTest(payer) ? "Amount in test sats" : "Amount in sats", text: $amount).marketDecimalKeyboard().focused($typingAmount).marketField().disabled(wallet.busy).accessibilityIdentifier("walletCodeAmount").onAppear { typingAmount = true }
                if let value = amountValue, text(value, payer) != exact(value, payer) { small(text(value, payer)) }
            }
            if let review = wallet.sendReview {
                card {
                    line("Amount", review.amountSat, review.mintUrl)
                    line("Fee", review.feeSat, review.mintUrl)
                    line("Total", review.maxTotalSat, review.mintUrl, total: true)
                }
                Button("Create code") { wallet.send(review) }.buttonStyle(PrimaryButton()).disabled(!ready || snapshot.reviewRequired).accessibilityIdentifier("walletCreateCode")
            } else {
                from
                Button("Create code") { create() }.buttonStyle(PrimaryButton()).disabled(!ready || amountValue == nil || snapshot.reviewRequired).accessibilityIdentifier("walletReviewCode")
            }
            small("You get a code to share. Anyone with this code can take the money. You can take it back until someone uses it.")
        }
    }
    private func codeReady(_ token: NativeWalletToken) -> some View {
        let value = text(token.amount, token.mint, test: token.testOnly), sats = exact(token.amount, token.mint, test: token.testOnly)
        return VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 6) {
                Text(value).marketFont(size: 34, weight: .semibold)
                small((value != sats ? sats + " · " : "") + "Fee " + exact(token.fee, token.mint, test: token.testOnly))
            }
            if codeCollected { Label("They have the money now.", systemImage: "checkmark.circle.fill").marketFont(size: 17, weight: .semibold).foregroundStyle(MarketTheme.green).accessibilityIdentifier("walletCodeCollected") }
            else { codeToShare(token) }
        }
    }
    private func codeToShare(_ token: NativeWalletToken) -> some View {
        VStack(alignment: .leading, spacing: 20) {
            Text("Anyone with this code can take the money. You can take it back until someone uses it.").foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
            if paymentCodeSource == token.token, let picture = paymentCodePicture, picture.utf8.count <= MarketQRCode.scannable {
                VStack(spacing: 8) {
                    MarketQRCode(text: picture, label: "Payment code", size: 300, long: true).privacySensitive().accessibilityIdentifier("walletCodeQR")
                    small("The other person can scan this, or you can send it to them.")
                }.frame(maxWidth: .infinity)
            }
            ShareLink(item: token.token) { Text("Share code") }.buttonStyle(PrimaryButton()).accessibilityIdentifier("walletShareCode")
            Button(copied ? "Copied" : "Copy code") { MarketPlatform.copyPaymentToClipboard(token.token); copied = true }.buttonStyle(PrimaryButton(dark: false)).accessibilityIdentifier("walletCopyCode")
            if let item = snapshot.activity.first(where: { $0.operationId == token.operationId }) { quiet("Take back") { takingBack = item }.disabled(!ready) }
        }
    }
    /// The same request asked twice is one payment, but only from the same place.
    private func create() {
        guard let value = amountValue else { return }
        if sendReviewedFrom != payer { sendReviewedFrom = payer; sendRequestID = UUID().uuidString }
        wallet.createCode(mint: payer, amount: value, requestID: sendRequestID)
    }
    private var nothingToSend: some View {
        VStack(alignment: .leading, spacing: 18) {
            Text("There is no money to send yet.").foregroundStyle(MarketTheme.muted)
            Button("Add money") { add(MoneyNeeded(mint: keeper, sats: 0)) }.buttonStyle(PrimaryButton())
        }
    }
    @ViewBuilder private var from: some View {
        if sources.count > 1 {
            HStack {
                Text("Pay from").marketFont(size: 15); Spacer()
                Picker("Pay from", selection: Binding(get: { payer }, set: { payFrom = $0 })) {
                    ForEach(sources, id: \.mint) { source in Text((source.test ? "Test money" : NativeWalletUnits.mintName(source.mint)) + " · " + text(source.sats, source.mint, test: source.test)).tag(source.mint) }
                }.labelsHidden().pickerStyle(.menu).disabled(wallet.busy)
            }
        }
    }
    private func line(_ title: String, _ sats: UInt64, _ mint: String, total: Bool = false) -> some View {
        let value = text(sats, mint), whole = exact(sats, mint)
        return HStack(alignment: .firstTextBaseline) {
            Text(title).foregroundStyle(total ? MarketTheme.ink : MarketTheme.muted); Spacer(minLength: 12)
            VStack(alignment: .trailing, spacing: 2) { Text(value); if value != whole { small(whole) } }
        }.marketFont(size: total ? 18 : 15, weight: total ? .semibold : .regular).accessibilityElement(children: .combine)
    }

    // MARK: Receive

    @ViewBuilder private var receive: some View {
        if let preview = wallet.preview {
            let value = text(preview.amount, preview.mint, test: preview.testOnly), sats = exact(preview.amount, preview.mint, test: preview.testOnly)
            VStack(alignment: .leading, spacing: 6) {
                Text(value).marketFont(size: 34, weight: .semibold)
                if value != sats { small(sats) }
                if isTest(preview.mint, preview.testOnly) { small("Test money without value.") }
            }
            card {
                Text("Kept by " + NativeWalletUnits.mintName(preview.mint)).marketFont(size: 17, weight: .semibold)
                Text(preview.mint).marketFont(size: 13).foregroundStyle(MarketTheme.muted).textSelection(.enabled)
                small("This service holds the money until you spend it. Accept it only if you trust them. They may take a small fee.")
            }
            receiveProblem
            Button(wallet.busy ? "Adding the money…" : "Accept") { if let whole { let store = store; wallet.accept(whole, mint: preview.mint) { try await store.loadWalletCredentials() } } }.buttonStyle(PrimaryButton()).disabled(wallet.busy).accessibilityIdentifier("walletAccept")
            anotherCode
        } else if let whole, wallet.error != NativeWalletModel.tokenReviewError {
            if wallet.busy || wallet.error == nil { Text("Adding the money to your wallet…").foregroundStyle(MarketTheme.muted) }
            else {
                receiveProblem
                Button("Try again") { setIncoming(whole) }.buttonStyle(PrimaryButton()).accessibilityIdentifier("walletReceiveAgain")
                anotherCode
            }
        } else {
            VStack(alignment: .leading, spacing: 10) {
                Text("Paste or scan a payment code").marketFont(size: 17, weight: .semibold)
                TextField("Payment code", text: Binding(get: { incoming }, set: setIncoming), axis: .vertical).lineLimit(3...5).marketFont(size: 14, design: .monospaced).marketField()
                    .marketNoAutocapitalization().autocorrectionDisabled().accessibilityLabel("Payment code").accessibilityIdentifier("walletCode")
                HStack(spacing: 22) {
                    MarketPasteButton { setIncoming($0) }
                    quiet("Scan", symbol: "qrcode.viewfinder") { scanning = .code }
                }
                if wallet.error != nil { receiveProblem } else { small(incoming.isEmpty ? "The money goes straight into your wallet." : WalletWords.plain(NativeWalletModel.tokenReviewError)) }
            }
        }
    }
    @ViewBuilder private var receiveProblem: some View {
        if let error = wallet.error { Text(WalletWords.plain(error)).marketFont(size: 15).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
    }
    private var anotherCode: some View { quiet("Use another code") { wallet.error = nil; setIncoming("") }.disabled(wallet.busy).accessibilityIdentifier("walletOtherCode") }

    // MARK: Backup and details

    private var more: some View {
        fold("Backup and details", $details, size: 17, spacing: 22) {
            if !untouched { saveBackup }
            restoreBackup
            if store.hasRecoveryWords, answeredLost || !store.asksForLostDevice { fold("Lost a device?", $lost) { lostDevice(asking: false) } }
            problem
            places
            if !untouched { quiet("Refresh", symbol: "arrow.clockwise") { wallet.refresh() }.disabled(!ready) }
        }
    }
    /// The whole line opens it, on the Mac too.
    private func fold<Content: View>(_ title: String, _ open: Binding<Bool>, size: CGFloat = 15, spacing: CGFloat = 14, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Button { withAnimation { open.wrappedValue.toggle() } } label: {
                HStack { Text(title).marketFont(size: size, weight: .semibold); Spacer(); Image(systemName: open.wrappedValue ? "chevron.up" : "chevron.down").marketFont(size: 13, weight: .semibold).foregroundStyle(MarketTheme.muted) }
                    .foregroundStyle(MarketTheme.ink).padding(.vertical, 6).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityValue(open.wrappedValue ? "Open" : "Closed").accessibilityIdentifier("walletFold." + title)
            if open.wrappedValue { VStack(alignment: .leading, spacing: spacing, content: content).frame(maxWidth: .infinity, alignment: .leading) }
        }
    }
    private var saveBackup: some View {
        fold("Save a backup", $saving) {
            small(WalletWords.whyBackup(words: wordsCoverMoney, outside: snapshot.balances.filter { $0.amount > 0 && $0.testOnly != true && !mints.all.contains($0.mint) }.map { NativeWalletUnits.mintName($0.mint) }))
                .task { wordsCoverMoney = (try? await store.loadRecoveryWords())??.money == true }
            SecureField("Backup password, at least 12 characters", text: $backupPassword).marketField().accessibilityLabel("Backup password, at least 12 characters")
            SecureField("Repeat password", text: $backupRepeat).marketField().accessibilityLabel("Repeat password")
            if let problem = WalletWords.passwordProblem(backupPassword, backupRepeat) { small(problem) }
            Button("Save backup") { let password = backupPassword; backupPassword = ""; backupRepeat = ""; wallet.exportBackup(password: password) }.buttonStyle(PrimaryButton(dark: false))
                .disabled(!ready || backupPassword.utf8.count < 12 || backupPassword != backupRepeat)
            if wallet.busy { small("Working…") }
            small("It holds everything in this wallet, locked with your password. Without the password nobody can open it, so keep that somewhere else.")
            small(WalletWords.backupOpens(words: store.hasRecoveryWords))
        }
    }
    @ViewBuilder private func lostDevice(asking: Bool) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            if asking { Text("Did you lose your other device?").marketFont(size: 17, weight: .semibold) }
            small("Your 12 words can bring the money of a lost device here. If you still use that device, leave the money there. A payment that nobody has collected yet comes back too, so pay it again.")
            Button("Bring my money here") { bringMoney() }.buttonStyle(PrimaryButton(dark: asking)).disabled(wallet.busy || startingWallet).accessibilityIdentifier("walletBringMoney")
            if asking { quiet("I still use it") { LostDevice.answer(store.snapshot.publicKey); answeredLost = true }.disabled(wallet.busy).accessibilityIdentifier("walletKeepApart") }
            if bringing && wallet.busy { small("Looking for your money. This can take a minute…") }
        }
    }
    private func bringMoney() {
        let owner = store.snapshot.publicKey, store = store
        bringing = true
        Task {
            do {
                guard let found = try await store.loadRecoveryWords(), store.snapshot.publicKey == owner else { return }
                wallet.collectWords(found.words, relays: NativeTestStorage.localRelay.map { [$0] } ?? store.snapshot.settings.relays) { try await store.loadWalletCredentials() } done: { LostDevice.answer(owner); answeredLost = true }
                untouched = false
            } catch { if store.snapshot.publicKey == owner { wallet.error = marketErrorMessage(error) } }
        }
    }
    private var restoreBackup: some View {
        fold("Restore a backup", $restoring) {
            Button(restoreEnvelope.isEmpty ? "Choose backup file" : "Backup file selected") { chooseRestore = true }.buttonStyle(PrimaryButton(dark: false)).disabled(wallet.busy || loadingRestoreFile)
            if restoreEnvelope.isEmpty { small("A backup from the app or from a browser opens here.") }
            else if restoreFromBrowser {
                small("This backup was made in a browser. Its money moves into the wallet on this device, so the browser has nothing left to spend.")
                SecureField("Backup password", text: $restorePassword).focused($typingPassword).marketField().id("restore").accessibilityLabel("Backup password")
                if let hint = WalletWords.passwordHint(restorePassword) { small(hint) }
                Button("Move the money here") { collect() }.buttonStyle(PrimaryButton()).disabled(wallet.busy || restorePassword.utf8.count < 12)
                if wallet.busy { small("Working…") }
            }
            else if let keeps = restoreBlocked { small(WalletWords.keeps(keeps)) }
            else {
                small("The wallet from your backup opens for your current profile on this device." + (untouched ? "" : " It takes the place of the empty wallet here."))
                if snapshot.activity.contains(where: { $0.kind == "top_up" && $0.status == "pending" }) { small("The code you made for adding money stops working then, so don’t pay it.") }
                SecureField("Backup password", text: $restorePassword).focused($typingPassword).marketField().id("restore").accessibilityLabel("Backup password")
                if let hint = WalletWords.passwordHint(restorePassword) { small(hint) }
                Toggle("I stopped using the original wallet and want to restore on this device", isOn: $stoppedOriginal).marketFont(size: 15)
                Button("Restore wallet") { restore() }.buttonStyle(PrimaryButton()).disabled(wallet.busy || !stoppedOriginal || restoreEnvelope.isEmpty || restorePassword.utf8.count < 12)
                if wallet.busy { small("Working…") }
            }
        }
    }
    private var finishedTrades: [String] { store.escrowCards.filter(\.past).map(\.id) }
    /// The key of a protected order is needed until its money has arrived where it belongs.
    private var restoreBlocked: String? {
        guard !untouched, let keeps = snapshot.keeps else { return nil }
        return keeps == "protected" && !finishedTrades.isEmpty && !store.escrowCards.contains { $0.joined && !$0.past } ? nil : keeps
    }
    private func collect() {
        let password = restorePassword, backup = restoreEnvelope, expectedOwner = store.snapshot.publicKey
        restorePassword = ""
        Task {
            do {
                let creds = try await store.loadWalletCredentials()
                guard store.snapshot.publicKey == expectedOwner else { return }
                wallet.collectBackup(creds, backup: backup, password: password)
            } catch {
                if store.snapshot.publicKey == expectedOwner { wallet.error = "Your wallet could not open. Nothing in it has changed." }
            }
        }
    }
    private func restore() {
        let expectedOwner = store.snapshot.publicKey, password = restorePassword, backup = restoreEnvelope, wasOpened = wallet.opened, finished = finishedTrades
        restorePassword = ""
        Task {
            let here = wasOpened ? try? await store.loadWalletCredentials() : nil
            guard store.snapshot.publicKey == expectedOwner else { return }
            guard !wasOpened || here != nil else { wallet.error = "Your wallet could not open. Nothing in it has changed."; return }
            wallet.restoreBackup(backup: backup, password: password, owner: expectedOwner, replacing: here, finished: finished) { seed in
                guard store.snapshot.publicKey == expectedOwner else { throw WalletCredentials.Failure.invalidIdentity }
                untouched = true
                return try await store.loadWalletCredentials(importedSeed: seed)
            }
        }
    }
    private var places: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Where your money is kept").marketFont(size: 15, weight: .medium)
            small("These services hold your bitcoin until you spend it. The key to it is on this device and in your backups.")
            ForEach(money, id: \.mint) { place in
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 2) { Text("Kept by " + NativeWalletUnits.mintName(place.mint)).marketFont(size: 15); if place.test { small("Test money without value") } }
                    Spacer(minLength: 12)
                    VStack(alignment: .trailing, spacing: 2) { let value = text(place.sats, place.mint, test: place.test), sats = exact(place.sats, place.mint, test: place.test); Text(value).marketFont(size: 15); if value != sats { small(sats) } }
                }.accessibilityElement(children: .combine)
            }
            HStack {
                Text("Keep new money at").marketFont(size: 15); Spacer(minLength: 8)
                Picker("Keep new money at", selection: Binding(get: { keeper }, set: { chosenKeeper = $0 })) { ForEach(keepers, id: \.self) { value in Text(NativeWalletUnits.mintName(value) + (isTest(value) ? " · Test money" : "")).tag(value) } }.labelsHidden().pickerStyle(.menu)
            }
        }
    }
}
