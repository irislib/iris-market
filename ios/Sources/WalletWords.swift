import Foundation

/// What the wallet page says about money, apart from how it looks.
enum WalletWords {
    struct Entry: Equatable {
        let title: String
        /// What is still open or did not happen. Nil once the money has simply moved.
        var note: String? = nil
        /// 1 came in, -1 went out, 0 did neither or cannot be told.
        var direction = 0
    }
    /// Every kind and status the core can report. A newer core may know more, so the rest stays neutral.
    static func entry(kind: String, status: String) -> Entry {
        let pending = status == "pending"
        switch (kind, status) {
        case ("top_up", "expired"): return Entry(title: "Not added", note: "The payment code ran out")
        case ("top_up", _): return pending ? Entry(title: "Adding money", note: "Waiting for the payment") : Entry(title: "Added", direction: 1)
        case ("token_send", "reclaimed"): return Entry(title: "Taken back")
        case ("token_send", "pending"), ("token_send", "complete"): return Entry(title: "Sent", note: pending ? "Payment code not used yet" : nil, direction: -1)
        case ("token_receive", "pending"), ("token_receive", "complete"): return pending ? Entry(title: "Receiving", note: "Not finished yet") : Entry(title: "Received", direction: 1)
        case ("lightning_payment", "pending"), ("lightning_payment", "complete"): return Entry(title: pending ? "Sending" : "Sent", note: pending ? "On its way" : nil, direction: -1)
        case ("escrow_funded", "complete"): return Entry(title: "Locked for an order", direction: -1)
        case ("escrow_received", "complete"): return Entry(title: "Order money received", direction: 1)
        default: return Entry(title: "Payment", note: ["pending": "Not finished yet", "expired": "Not completed", "reclaimed": "Taken back"][status])
        }
    }

    struct Money: Equatable { let mint: String, sats: UInt64, test: Bool }
    /// Test money is never part of what somebody has.
    static func totals(_ kept: [Money]) -> (real: UInt64, test: UInt64) {
        func sum(_ test: Bool) -> UInt64 {
            kept.filter { $0.test == test }.reduce(0) { let (total, over) = $0.addingReportingOverflow($1.sats); return over ? .max : total }
        }
        return (sum(false), sum(true))
    }
    /// Where a payment can come from, the largest amount first. Test money cannot pay a real invoice.
    static func sources(_ kept: [Money], test: Bool) -> [Money] {
        kept.filter { $0.sats > 0 && (test || !$0.test) }.sorted { $0.test != $1.test ? !$0.test : $0.sats > $1.sats }
    }
    /// The place somebody chose if it has money, or else the one with the most.
    static func payer(_ sources: [Money], chosen: String) -> String {
        sources.first { $0.mint == chosen }?.mint ?? sources.first?.mint ?? chosen
    }

    /// A payment code that was already used, which the wallet only names in its own terms.
    static func gone(_ reason: String) -> String? {
        reason.range(of: "already spent", options: .caseInsensitive) == nil ? nil : "This money is gone: it was already collected, or the sender took it back. Check your wallet."
    }
    static let received = "Token received."
    /// The wallet session's messages in the words of this page.
    static func plain(_ message: String) -> String {
        let reclaimed = " reclaimed into this wallet."
        if message.hasSuffix(reclaimed) { return "You took back " + message.dropLast(reclaimed.count) + "." }
        switch message {
        case received: return "Money received."
        case "Lightning payment confirmed by the mint.": return "Paid."
        case "Lightning payment is pending.": return "Your payment is on its way. Refresh later to see it arrive."
        case "No unredeemed funds were returned. Refresh to check this payment.": return "Nothing came back. Someone may have used the code already."
        case "Wallet restored. Stop using the original copy and refresh before spending.": return "Wallet restored. Don’t use the old one again."
        case "Could not read this Cashu token. Check that you copied the whole token.": return "This payment code could not be read. Check that you copied all of it."
        case "The wallet could not finish this request. Your saved funds and pending transfers are preserved. Try refreshing before retrying.": return "The wallet could not finish this. Your money and unfinished payments are still saved here. Refresh before you try again."
        default: return message
        }
    }
}
