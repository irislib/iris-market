import Foundation

/// The services that can hold people's money. They close now and then, so each one is asked whether it still
/// takes new money before a payment starts there.
@MainActor final class PaymentMints: ObservableObject {
    static let shared = PaymentMints()
    @Published private(set) var seen: [String: PaymentMint] = [:]
    private static let test = "https://testnut.cashu.space"
    private let offered = paymentMints()
    /// A developer's own test service, only in development builds.
    static var local: String? {
        #if DEBUG
        if let mint = ProcessInfo.processInfo.environment["MARKET_ESCROW_TEST_MINT"], mint.hasPrefix("http://127.0.0.1:") { return mint }
        #endif
        return nil
    }

    var all: [String] { [Self.local].compactMap { $0 } + offered + [Self.test] }
    var closed: [String] { all.filter { seen[$0]?.open == false } }
    /// Where new money goes unless the person chooses something else.
    var preferred: String { Self.local ?? offered.first { seen[$0]?.open != false } ?? offered.first ?? Self.test }
    func isClosed(_ mint: String) -> Bool { seen[mint]?.open == false }
    /// Why no money can be added there now.
    func refusal(_ mint: String) -> String? {
        guard let state = seen[mint], !state.open else { return nil }
        return "You can’t add money here right now. " + (state.notice.isEmpty ? "Try again later." : state.notice)
    }
    /// What people should know about the services that hold their money.
    func notices(_ mints: [String]) -> [String] { mints.compactMap { seen[$0]?.notice }.filter { !$0.isEmpty } }

    func check(_ mints: [String] = []) async {
        let asked = Set((Self.local == nil ? offered : []) + mints).filter { $0.hasPrefix("https://") && !NativeWalletUnits.isTest($0) }
        guard !asked.isEmpty else { return }
        let answers = await Task.detached(priority: .userInitiated) { (try? checkPaymentMints(mints: Array(asked))) ?? [] }.value
        for answer in answers where seen[answer.url] != answer { seen[answer.url] = answer }
    }
}
