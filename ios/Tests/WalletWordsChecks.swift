import Foundation

@main struct WalletWordsChecks {
    static func main() {
        func entry(_ kind: String, _ status: String = "complete") -> WalletWords.Entry { WalletWords.entry(kind: kind, status: status) }
        precondition(entry("top_up") == .init(title: "Added", direction: 1))
        precondition(entry("top_up", "pending").direction == 0 && entry("top_up", "pending").note != nil)
        precondition(entry("top_up", "expired").title == "Not added")
        precondition(entry("token_send") == .init(title: "Sent", direction: -1))
        precondition(entry("token_send", "pending").note == "Payment code not used yet")
        precondition(entry("token_send", "reclaimed") == .init(title: "Taken back"))
        precondition(entry("token_receive") == .init(title: "Received", direction: 1))
        precondition(entry("lightning_payment") == .init(title: "Sent", direction: -1))
        precondition(entry("escrow_funded") == .init(title: "Locked for an order", direction: -1))
        precondition(entry("escrow_received") == .init(title: "Order money received", direction: 1))
        precondition(entry("something_new") == .init(title: "Payment"))
        precondition(entry("something_new", "pending") == .init(title: "Payment", note: "Not finished yet"))
        precondition(entry("token_receive", "something_new") == .init(title: "Payment"))

        precondition(WalletWords.gone("Operation(reason: \"This money was already spent\")") != nil && WalletWords.gone("The mint is away") == nil)
        precondition(NativeDefaultPicture(seed: String(repeating: "11", count: 32)).hue == 240 && Set(NativeDefaultPicture(seed: String(repeating: "11", count: 32)).cells.map { "\($0.x)\($0.y)" }) == Set("00 04 13 21 24 40 44 33".split(separator: " ").map(String.init)))
        precondition(NativeDefaultPicture(seed: String(repeating: "ab", count: 32)).hue == 0 && Set(NativeDefaultPicture(seed: String(repeating: "ab", count: 32)).cells.map { "\($0.x)\($0.y)" }) == Set("00 04 11 14 20 40 44 31 34".split(separator: " ").map(String.init)))
        let coinos = WalletWords.Money(mint: "https://mint.coinos.io", sats: 200, test: false)
        let other = WalletWords.Money(mint: "https://other.example", sats: 900, test: false)
        let test = WalletWords.Money(mint: "https://testnut.cashu.space", sats: 5000, test: true)
        precondition(WalletWords.totals([coinos, test, other]) == (1100, 5000))
        precondition(WalletWords.totals([test]) == (0, 5000) && WalletWords.totals([]) == (0, 0))
        precondition(WalletWords.totals([coinos, .init(mint: "x", sats: .max, test: false)]).real == .max)
        precondition(WalletWords.sources([test, coinos, other], test: false) == [other, coinos])
        precondition(WalletWords.sources([test, coinos, other], test: true) == [other, coinos, test])
        precondition(WalletWords.payer([other, coinos], chosen: coinos.mint) == coinos.mint)
        precondition(WalletWords.payer([other], chosen: coinos.mint) == other.mint)
        precondition(WalletWords.payer([], chosen: coinos.mint) == coinos.mint)

        precondition(WalletWords.backupName("Bea Buyer / 2", Date(timeIntervalSince1970: 1_798_156_800), zone: TimeZone(identifier: "UTC")!) == "iris-market-wallet-Bea-Buyer-2-2026-12-25")
        precondition(WalletWords.backupName("", Date(timeIntervalSince1970: 1_798_156_800), zone: TimeZone(identifier: "UTC")!) == "iris-market-wallet-2026-12-25")
        precondition(WalletWords.passwordProblem("short", "") == nil && WalletWords.passwordProblem("short", "short")?.contains("12") == true)
        precondition(WalletWords.passwordProblem("long enough to use", "long enough to us")?.contains("not the same") == true && WalletWords.passwordProblem("long enough to use", "long enough to use") == nil)
        precondition(WalletWords.restoreProblem("This backup belongs to another profile; its wallet was preserved").contains("Sign in with that profile"))
        precondition(WalletWords.restoreProblem("Backup password is incorrect or the backup was changed").contains("password"))
        precondition(WalletWords.restoreProblem("Invalid native wallet backup").contains("isn’t a wallet backup") && WalletWords.restoreProblem("disk full").contains("could not be restored"))
        precondition(Set(["money", "unfinished", "protected"].map(WalletWords.keeps)).count == 3)
        precondition(WalletWords.plain("12 sats reclaimed into this wallet.") == "You took back 12 sats.")
        precondition(WalletWords.plain(WalletWords.received) == "Money received.")
        precondition(WalletWords.plain("Something else.") == "Something else.")
        print("Wallet wording checks passed.")
    }
}
