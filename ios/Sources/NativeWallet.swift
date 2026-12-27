import Foundation
import SwiftUI
import CryptoKit

struct NativeWalletBalance: Decodable, Identifiable, Sendable {
    let testOnly: Bool?
    var id: String { mint + ":" + unit }
    let mint: String
    let unit: String
    let amount: UInt64
}
struct NativeWalletActivity: Decodable, Identifiable, Sendable {
    let testOnly: Bool?
    let id: String
    let kind: String
    let status: String
    let mint: String
    let amount: UInt64
    let fee: UInt64?
    let createdAt: UInt64
    let operationId: String?
    /// How much of a payment that was taken back came in again, after fees.
    let back: UInt64?
    var title: String {
        switch kind {
        case "escrow_funded": return "Escrow funded"
        case "escrow_received": return "Escrow funds received"
        case "top_up": return "Top up"
        case "token_send": return "Sent token"
        case "token_receive": return "Received token"
        case "lightning_payment": return "Lightning payment"
        default: return "Transfer"
        }
    }
}
struct NativeWalletSnapshot: Decodable, Sendable {
    var balances: [NativeWalletBalance] = []
    var activity: [NativeWalletActivity] = []
    var warningCount: Int = 0
    var reviewRequired: Bool = false
    /// Why a backup can't take this wallet's place. Nil while nothing would be lost.
    var keeps: String? = nil
    /// Only right after a restored wallet was checked.
    var checked: Checked? = nil
    struct Checked: Decodable, Sendable { let gone: UInt64, found: UInt64, testOnly: Bool }
    /// Somebody looked around or made a code, but no money ever came.
    var unused: Bool { keeps == nil && activity.allSatisfy { $0.kind == "top_up" && $0.status != "complete" } }
}
struct NativeWalletPreview: Decodable, Sendable {
    let testOnly: Bool?
    let mint: String
    let amount: UInt64
    let unit: String
}
struct NativeWalletInvoice: Decodable, Sendable {
    let testOnly: Bool?
    var isTest: Bool { testOnly == true || NativeWalletUnits.isTest(mint) }
    /// The entry in the activity that is complete once the money has arrived.
    let id: String?
    let mint: String
    let amount: UInt64
    let invoice: String
    let expiresAt: UInt64
}
struct NativeWalletToken: Decodable, Sendable {
    let testOnly: Bool?
    let mint: String
    let amount: UInt64
    let fee: UInt64
    let operationId: String
    let token: String
}
/// What went wrong, already in words for the person who sees it.
struct NativeWalletProblem: Error { let message: String }
struct NativeWalletSendReview: Decodable, Sendable {
    let requestId: String
    let mintUrl: String
    let amountSat: UInt64
    let feeSat: UInt64
    let maxTotalSat: UInt64
    let existing: Bool
}
struct NativeWalletLightningReview: Decodable, Sendable {
    let mintUrl: String
    let quoteId: String
    let amountSat: UInt64
    let feeSat: UInt64
    let maxTotalSat: UInt64
    let expiryUnix: UInt64
    let state: String
}
struct NativeWalletLightningResult: Decodable, Sendable {
    let amountSat: UInt64
    let feeSat: UInt64?
    let state: String
}
enum NativeOrderPaymentIdentity {
    /// Trying a payment again reuses the wallet's saved transfer, so it is only paid once. Sending money back is
    /// another transfer, and so is paying again after taking the money back: that is what `round` counts.
    static func request(orderID: String, mint: String, amount: String, returning: Bool = false, round: Int = 0) -> String {
        (returning ? "order-return:" : "order-payment:") + SHA256.hash(data: Data((orderID + "\n" + mint + "\n" + amount + (round > 0 ? "\n\(round)" : "")).utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
struct NativeWalletCollected: Decodable { let amount: UInt64; let testOnly: Bool; let left: UInt64; let locked: UInt64; let unfinished: Bool; let unreached: [String]? }
enum NativeWalletUnits {
    static func isTest(_ mint: String) -> Bool { ["testnut.cashu.space", "nofees.testnut.cashu.space"].contains(URL(string: mint)?.host) || mint == local }
    /// A developer's own test service, only in development builds.
    static var local: String? {
        #if DEBUG
        if let mint = ProcessInfo.processInfo.environment["MARKET_ESCROW_TEST_MINT"], mint.hasPrefix("http://127.0.0.1:") { return mint }
        #endif
        return nil
    }
    static func amount(_ value: UInt64, mint: String) -> String { NativeMoney.sats(value, test: isTest(mint)) }
    static func mintName(_ mint: String) -> String { URL(string: mint)?.host ?? mint }
}

/// All blocking FFI work is serialized off the main actor. Bearer tokens never enter MarketSnapshot.
private actor NativeWalletSession {
    private var wallet: MarketWallet?
    private func decode<T: Decodable>(_ text: String) throws -> T {
        let decoder = JSONDecoder(); decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(T.self, from: Data(text.utf8))
    }
    private func opened() throws -> MarketWallet {
        guard let wallet else { throw WalletCredentials.Failure.invalidIdentity }; return wallet
    }
    func open(_ material: WalletCredentials.Material) async throws -> NativeWalletSnapshot {
        if wallet == nil {
            await EscrowWalletRegistry.shared.closeAll()
            wallet = try MarketWallet(baseDir: material.baseDirectory.path, ownerPublicKey: material.owner, devicePublicKey: material.device, seed: material.seed)
        }
        return try decode(opened().snapshot(refresh: false))
    }
    func snapshot(refresh: Bool) throws -> NativeWalletSnapshot { try decode(opened().snapshot(refresh: refresh)) }
    func preview(_ token: String) throws -> NativeWalletPreview { try decode(previewCashuToken(token: token)) }
    private struct Received: Decodable { let amount: UInt64 }
    /// How much came in, after fees.
    func receive(_ token: String, mint: String) throws -> UInt64 { let came: Received = try decode(opened().receive(token: token, approvedMint: mint)); return came.amount }
    func takeBack(_ token: String, mint: String) throws -> UInt64 { try opened().takeBack(token: token, mint: mint) }
    func isUnsent(_ requestID: String) throws -> Bool { try opened().isUnsent(requestId: requestID) }
    /// True when the payment service still holds the money.
    func bringBack(_ requestID: String) throws -> Bool { let back: BroughtBack = try decode(opened().bringBack(requestId: requestID)); return back.state == "held" }
    private struct BroughtBack: Decodable { let state: String }
    /// Money for a cancelled order goes back whole, or a little less when fees take the rest.
    func previewRefund(mint: String, amount: UInt64, requestID: String) throws -> NativeWalletSendReview { try decode(opened().previewRefund(mint: mint, amount: amount, requestId: requestID)) }
    func previewSend(mint: String, amount: UInt64, requestID: String) throws -> NativeWalletSendReview { try decode(opened().previewSend(mint: mint, amount: amount, requestId: requestID)) }
    func sendReviewed(_ review: NativeWalletSendReview) throws -> NativeWalletToken { try decode(opened().sendReviewed(mint: review.mintUrl, amount: review.amountSat, maxFee: review.feeSat, requestId: review.requestId)) }
    func previewLightning(mint: String, invoice: String) throws -> NativeWalletLightningReview { try decode(opened().previewLightning(mint: mint, invoice: invoice)) }
    func payLightning(_ review: NativeWalletLightningReview) throws -> NativeWalletLightningResult { try decode(opened().payLightning(mint: review.mintUrl, quoteId: review.quoteId, maxFee: review.feeSat)) }
    func backup(password: String) throws -> String { try opened().exportBackup(password: password) }
    func collect(backup: String, password: String) throws -> NativeWalletCollected { try decode(opened().collectBrowserBackup(backup: backup, password: password)) }
    func collect(words: String, relays: [String]) throws -> NativeWalletCollected { try decode(opened().collectFromWords(words: words, relays: relays)) }
    func backupSeed(backup: String, password: String, owner: String) throws -> String { try nativeWalletBackupSeed(backup: backup, password: password, expectedOwner: owner) }
    /// Makes room for a backup. A wallet that turns out to hold something opens again as it was.
    func clearEmpty(_ old: WalletCredentials.Material, finished: [String]) async throws {
        wallet = nil
        await EscrowWalletRegistry.shared.closeAll()
        do { try clearEmptyNativeWallet(baseDir: old.baseDirectory.path, ownerPublicKey: old.owner, devicePublicKey: old.device, seed: old.seed, finishedTrades: finished) }
        catch { _ = try await open(old); throw error }
    }
    func restore(material: WalletCredentials.Material, backup: String, password: String) async throws -> NativeWalletSnapshot {
        guard wallet == nil else { throw WalletCredentials.Failure.invalidRecoveryKey }
        await EscrowWalletRegistry.shared.closeAll()
        try restoreNativeWalletBackup(baseDir: material.baseDirectory.path, ownerPublicKey: material.owner, devicePublicKey: material.device, backup: backup, password: password, savedSeed: material.seed)
        return try await open(material)
    }
    func invoice(mint: String, amount: UInt64) throws -> NativeWalletInvoice { try decode(opened().topUp(mint: mint, amount: amount)) }
    func token(_ id: String) throws -> NativeWalletToken { try decode(opened().pendingToken(operationId: id)) }
    func reclaim(mint: String, id: String) throws -> UInt64 { try opened().reclaim(mint: mint, operationId: id) }
    func close() { wallet = nil }
}

@MainActor final class NativeWalletModel: ObservableObject {
    @Published var snapshot = NativeWalletSnapshot()
    @Published var busy = false
    @Published var opened = false
    @Published var error: String?
    /// How much to add when the wallet has too little for what was asked.
    @Published var missing: UInt64?
    /// Some of it was used by another copy of this wallet.
    @Published var usedElsewhere = false
    @Published var notice: String?
    @Published var preview: NativeWalletPreview?
    @Published var invoice: NativeWalletInvoice?
    @Published var token: NativeWalletToken?
    @Published var sendReview: NativeWalletSendReview?
    @Published var lightningReview: NativeWalletLightningReview?
    @Published var encryptedBackup: String?
    private let session = NativeWalletSession()
    private var epoch = 0
    private var tokenReviewGeneration = 0
    static let tokenReviewError = "Could not read this Cashu token. Check that you copied the whole token."
    private static func missing(_ text: String) -> UInt64? {
        text.range(of: "Add [0-9]+ sats", options: .regularExpression).flatMap { UInt64(text[$0].dropFirst(4).dropLast(5)) }
    }
    private func run(_ body: @escaping () async throws -> Void) {
        guard !busy else { return }; busy = true; error = nil; missing = nil; let current = epoch
        Task {
            do { try await body() } catch { if current == epoch { self.missing = Self.missing(String(describing: error)); self.usedElsewhere = self.missing != nil && String(describing: error).contains("used on another device"); self.error = (error as? NativeWalletProblem)?.message ?? (self.missing != nil ? "Your wallet doesn’t have enough for this and the fee yet." : WalletWords.known(String(describing: error)) ?? WalletWords.failed) } }
            // What moved to another device is not in the balance any more.
            if current == epoch, usedElsewhere, opened, let value = try? await session.snapshot(refresh: false), current == epoch { snapshot = value }
            if current == epoch { busy = false }
        }
    }
    func open(_ material: WalletCredentials.Material) { run { let current = self.epoch; let value = try await self.session.open(material); guard current == self.epoch else { return }; self.snapshot = value; self.opened = true } }
    func refresh() { run { let current = self.epoch; let value = try await self.session.snapshot(refresh: true); guard current == self.epoch else { return }; self.snapshot = value; if let checked = value.checked { self.notice = Self.words(checked) } } }
    /// Looks for money on its way without holding anybody up: what they press meanwhile comes next, and its result counts.
    func look() async {
        let current = epoch; guard opened, !busy, !snapshot.reviewRequired else { return }
        guard let value = try? await session.snapshot(refresh: true), current == epoch, !busy else { return }; snapshot = value
    }
    private static func words(_ checked: NativeWalletSnapshot.Checked) -> String {
        func text(_ sats: UInt64) -> String? { sats == 0 ? nil : NativeMoney.sats(sats, test: checked.testOnly) }
        return WalletWords.checked(gone: text(checked.gone), found: text(checked.found))
    }
    func clearTokenReview() {
        tokenReviewGeneration += 1; preview = nil
        if error == Self.tokenReviewError { error = nil }
    }
    func clearActionFeedback() { clearTokenReview(); notice = nil }
    /// Reads a payment code. Money kept by a service this person already uses goes straight in; for any other, `preview` asks first.
    func take(_ value: String, uses: @escaping (String) -> Bool, material: @escaping () async throws -> WalletCredentials.Material) {
        guard !busy else { return }
        clearTokenReview()
        let generation = tokenReviewGeneration
        run {
            let current = self.epoch, preview: NativeWalletPreview
            do { preview = try await self.session.preview(value) } catch {
                if current == self.epoch, generation == self.tokenReviewGeneration { self.error = Self.tokenReviewError }
                return
            }
            guard current == self.epoch, generation == self.tokenReviewGeneration else { return }
            if uses(preview.mint) { try await self.putIn(value, preview.mint, material) } else { self.preview = preview }
        }
    }
    func accept(_ value: String, mint: String, material: @escaping () async throws -> WalletCredentials.Material) { run { try await self.putIn(value, mint, material) } }
    /// The wallet is made when money first comes in.
    private func putIn(_ value: String, _ mint: String, _ material: () async throws -> WalletCredentials.Material) async throws {
        let current = epoch
        if !opened {
            let first = try await session.open(try await material())
            guard current == epoch else { return }
            snapshot = first; opened = true
        }
        var came: UInt64 = 0
        try await settling(value) { came = try await session.receive(value, mint: mint); return came }
        let after = try await session.snapshot(refresh: false)
        guard current == epoch else { return }
        snapshot = after; preview = nil; notice = came > 0 ? "You got \(NativeWalletUnits.amount(came, mint: mint))." : "The money is in your wallet."
    }
    /// Orders and messages say where the money is once a wallet has found out: how much of it is here, or nil when somebody used it.
    var found: (_ token: String, _ came: UInt64?) -> Void = { _, _ in }
    /// Told before the wallet begins to find that out.
    var collecting: (_ token: String) -> Void = { _ in }
    /// Tells an order that a payment isn't on its way any more, and whether nothing of it is left.
    var stopped: (_ requestID: String, _ over: Bool) -> Void = { _, _ in }
    private func settling(_ token: String, _ move: () async throws -> UInt64) async throws {
        collecting(token)
        do { let came = try await move(); found(token, came) } catch {
            if WalletWords.gone(String(describing: error)) != nil { found(token, nil) }
            throw error
        }
    }
    /// Collects a payment sent for one order into this wallet.
    func collect(material: WalletCredentials.Material, token: String, mint: String, done: @escaping () -> Void) {
        once(material, token, done) { try await self.session.receive(token, mint: mint) }
    }
    /// Brings back money this person sent for an order, while nobody has collected it.
    func takeBack(material: WalletCredentials.Material, token: String, mint: String, done: @escaping () -> Void) {
        once(material, token, done, gone: WalletWords.sentGone) { try await self.session.takeBack(token, mint: mint) }
    }
    private func once(_ material: WalletCredentials.Material, _ token: String, _ done: @escaping () -> Void, gone: String? = nil, _ move: @escaping () async throws -> UInt64) {
        run {
            let current = self.epoch
            _ = try await self.session.open(material)
            do { try await self.settling(token, move) } catch {
                await self.session.close()
                if let gone, WalletWords.gone(String(describing: error)) != nil { throw NativeWalletProblem(message: gone) }
                throw error
            }
            await self.session.close()
            guard current == self.epoch else { return }
            done()
        }
    }
    /// Money of payments that were started here and never reached anybody.
    func bringBack(material: WalletCredentials.Material, payments: [String], done: @escaping () -> Void) {
        run {
            let current = self.epoch
            _ = try await self.session.open(material)
            var held = false
            do { for id in payments { if try await self.session.bringBack(id) { held = true }; self.stopped(id, true) } } catch { await self.session.close(); throw error }
            await self.session.close()
            if held { throw NativeWalletProblem(message: WalletWords.held) }
            guard current == self.epoch else { return }
            done()
        }
    }
    func reviewSend(mint: String, amount: UInt64, requestID: String) { run { let current = self.epoch; let review = try await self.session.previewSend(mint: mint, amount: amount, requestID: requestID); guard current == self.epoch else { return }; self.sendReview = review } }
    /// Makes a payment code. A fee is shown first.
    func createCode(mint: String, amount: UInt64, requestID: String) {
        run {
            let current = self.epoch, review = try await self.session.previewSend(mint: mint, amount: amount, requestID: requestID)
            guard current == self.epoch else { return }
            if review.feeSat > 0 { self.sendReview = review } else { try await self.make(review) }
        }
    }
    func send(_ review: NativeWalletSendReview) { run { try await self.make(review) } }
    private func make(_ review: NativeWalletSendReview) async throws {
        let current = epoch, token = try await session.sendReviewed(review), after = try await session.snapshot(refresh: false)
        guard current == epoch else { return }
        self.token = token; sendReview = nil; snapshot = after
    }
    func reviewLightning(mint: String, invoice: String) { run { let current = self.epoch; let review = try await self.session.previewLightning(mint: mint, invoice: invoice); guard current == self.epoch else { return }; self.lightningReview = review } }
    func payLightning(_ review: NativeWalletLightningReview) { run { let current = self.epoch; let result = try await self.session.payLightning(review); let snapshot = try await self.session.snapshot(refresh: false); guard current == self.epoch else { return }; self.snapshot = snapshot; self.lightningReview = nil; self.notice = result.state == "paid" ? "Lightning payment confirmed by the mint." : "Lightning payment is pending." } }
    func exportBackup(password: String) { run { let current = self.epoch; let backup = try await self.session.backup(password: password); guard current == self.epoch else { return }; self.encryptedBackup = backup } }
    /// Money from a browser joins the wallet here, whatever that already holds.
    func collectBackup(_ material: WalletCredentials.Material, backup: String, password: String) {
        run {
            let current = self.epoch
            do {
                let opened = try await self.session.open(material)
                guard current == self.epoch else { return }
                self.snapshot = opened; self.opened = true
                let found = try await self.session.collect(backup: backup, password: password), snapshot = try await self.session.snapshot(refresh: false)
                guard current == self.epoch else { return }
                self.snapshot = snapshot
                func sats(_ value: UInt64) -> String? { value == 0 ? nil : NativeMoney.sats(value, test: found.testOnly) }
                let text = WalletWords.collected(sats(found.amount), left: sats(found.left), locked: sats(found.locked), unfinished: found.unfinished)
                if found.amount == 0, found.left > 0 { throw NativeWalletProblem(message: text) }
                self.notice = text
            } catch let problem as NativeWalletProblem { throw problem } catch { throw NativeWalletProblem(message: WalletWords.restoreProblem(String(describing: error))) }
        }
    }
    /// Money of the person's lost devices joins the wallet here. Asking again brings only what was left behind.
    func collectWords(_ words: String, relays: [String], material: @escaping () async throws -> WalletCredentials.Material, done: @escaping () -> Void) {
        run {
            let current = self.epoch
            let opened = try await self.session.open(try await material())
            guard current == self.epoch else { return }
            self.snapshot = opened; self.opened = true
            let found = try await self.session.collect(words: words, relays: relays), snapshot = try await self.session.snapshot(refresh: false)
            guard current == self.epoch else { return }
            self.snapshot = snapshot
            func sats(_ value: UInt64) -> String? { value == 0 ? nil : NativeMoney.sats(value, test: found.testOnly) }
            let silent = (found.unreached ?? []).map(NativeWalletUnits.mintName)
            self.notice = WalletWords.fromWords(sats(found.amount), left: sats(found.left), silent: silent)
            if found.left == 0 && silent.isEmpty { done() }
        }
    }
    /// `replacing` is the wallet of this device, which has to be empty.
    func restoreBackup(backup: String, password: String, owner: String, replacing: WalletCredentials.Material?, finished: [String], material: @escaping (String) async throws -> WalletCredentials.Material) {
        run {
            let current = self.epoch
            do {
                let seed = try await self.session.backupSeed(backup: backup, password: password, owner: owner)
                guard current == self.epoch else { return }
                if let replacing { try await self.session.clearEmpty(replacing, finished: finished); guard current == self.epoch else { return }; self.opened = false; self.snapshot = NativeWalletSnapshot() }
                let snapshot = try await self.session.restore(material: try await material(seed), backup: backup, password: password)
                guard current == self.epoch else { return }
                self.snapshot = snapshot; self.opened = true; self.notice = "Wallet restored. Don’t use the old wallet again."
            } catch { throw NativeWalletProblem(message: WalletWords.restoreProblem(String(describing: error))) }
        }
    }
    func reviewOrder(material: WalletCredentials.Material, mint: String, amount: UInt64, requestID: String, returning: Bool = false, earlier: [String] = []) { run { let current = self.epoch; let snapshot = try await self.session.open(material); await self.bringBackEarlier(earlier); let review = returning ? try await self.session.previewRefund(mint: mint, amount: amount, requestID: requestID) : try await self.session.previewSend(mint: mint, amount: amount, requestID: requestID); guard current == self.epoch else { return }; self.opened = true; self.snapshot = snapshot; self.sendReview = review } }
    /// Before another payment for the same order: what an earlier one left behind is spent first.
    private func bringBackEarlier(_ payments: [String]) async {
        for id in payments where (try? await session.bringBack(id)) != nil { stopped(id, true) }
    }
    /// `queueToken` runs also when the page was closed meanwhile: by then the money has left the wallet.
    func payOrder(_ review: NativeWalletSendReview, started: @escaping () async throws -> Void, queueToken: @escaping (String) async throws -> Void) {
        let stopped = stopped
        run {
            let current = self.epoch
            try await started()
            do {
                let token = try await self.session.sendReviewed(review)
                if current == self.epoch { self.token = token }
                try await queueToken(token.token)
            } catch {
                let left = try? await self.session.isUnsent(review.requestId)
                stopped(review.requestId, left == false)
                throw error
            }
            guard current == self.epoch else { return }
            let snapshot = try await self.session.snapshot(refresh: false)
            guard current == self.epoch else { return }
            self.snapshot = snapshot
        }
    }

    func topUp(mint: String, amount: UInt64) { run { let current = self.epoch; let invoice = try await self.session.invoice(mint: mint, amount: amount); let snapshot = try await self.session.snapshot(refresh: false); guard current == self.epoch else { return }; self.invoice = invoice; self.snapshot = snapshot } }
    func showToken(_ id: String) { run { let current = self.epoch; let token = try await self.session.token(id); guard current == self.epoch else { return }; self.token = token } }
    func reclaim(_ item: NativeWalletActivity) {
        guard let id = item.operationId else { return }
        run {
            let current = self.epoch, code = try? await self.session.token(id).token
            var notice = WalletWords.used, came: UInt64?
            if let code { self.collecting(code) }
            do {
                let reclaimed = try await self.session.reclaim(mint: item.mint, id: id)
                came = reclaimed > 0 ? reclaimed : nil
                notice = reclaimed > 0 ? NativeWalletUnits.amount(reclaimed, mint: item.mint) + " reclaimed into this wallet." : "No unredeemed funds were returned. Refresh to check this payment."
            } catch { if WalletWords.gone(String(describing: error)) == nil { throw error } }
            if let code { self.found(code, came) }
            let snapshot = try await self.session.snapshot(refresh: false)
            guard current == self.epoch else { return }
            self.snapshot = snapshot; self.token = nil; self.notice = notice
        }
    }
    func clear() { epoch += 1; busy = false; opened = false; token = nil; invoice = nil; preview = nil; sendReview = nil; lightningReview = nil; encryptedBackup = nil; notice = nil; snapshot = NativeWalletSnapshot(); Task { await session.close() } }
}
