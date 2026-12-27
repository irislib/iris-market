import Foundation

/// What the wallet page says about money, apart from how it looks.
enum WalletWords {
    /// How often an open wallet looks again for money on its way, and for how long.
    static let looks = 15
    static let lookAgain: UInt64 = 20_000_000_000
    /// The same while a code is on the screen for somebody to scan.
    static let codeLooks = 30
    static let codeLookAgain: UInt64 = 10_000_000_000
    /// Why money is missing that was there a moment ago.
    static let elsewhereUsed = "Some of this wallet’s money was used on another device."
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
        case ("escrow_funded", "pending"): return Entry(title: "Locking for an order", note: "Not finished yet", direction: -1)
        case ("escrow_funded", "complete"): return Entry(title: "Locked for an order", direction: -1)
        case ("escrow_received", "complete"): return Entry(title: "Order money received", direction: 1)
        case ("escrow_refunded", "complete"): return Entry(title: "Order money came back", direction: 1)
        case ("used_elsewhere", _): return Entry(title: "Used on another device", direction: -1)
        case ("held", _): return Entry(title: "Held by the payment service", note: "It isn’t lost, and comes back later")
        default: return Entry(title: "Payment", note: ["pending": "Not finished yet", "expired": "Not completed", "reclaimed": "Taken back"][status])
        }
    }

    /// Why the button below stays off while somebody types.
    static func passwordHint(_ password: String) -> String? {
        password.isEmpty || password.utf8.count >= 12 ? nil : "The password of a backup has at least 12 characters."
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
    static let goneText = "This money is gone: it was already collected, or the sender took it back. Check your wallet."
    /// The same for somebody who sent it and wants it back.
    static let sentGone = "This payment is gone: it was collected, or you took it back on your other device."
    static func gone(_ reason: String) -> String? {
        reason.range(of: "already spent", options: .caseInsensitive) == nil ? nil : goneText
    }
    /// A payment code of this person that somebody else used before they took it back.
    static let used = "Somebody has already used this code, so the money is theirs now. It can’t come back."
    static let held = "The payment service still holds this money. It isn’t lost, and comes back later."
    /// What the wallet knows about money that it could not move, in the words of this page.
    static func known(_ reason: String) -> String? {
        gone(reason) ?? (reason.range(of: "still holds this money", options: .caseInsensitive) == nil ? nil : held)
    }
    static let failed = "This didn’t work. Your money and unfinished payments are still saved here. Check your connection and try again."
    /// Tells backups apart by person and day. Only letters and digits of the name go into it.
    static func backupName(_ person: String, _ day: Date = Date(), zone: TimeZone = .current) -> String {
        let name = person.split { !$0.isLetter && !$0.isNumber }.joined(separator: "-").prefix(40)
        var calendar = Calendar(identifier: .gregorian); calendar.timeZone = zone
        let parts = calendar.dateComponents([.year, .month, .day], from: day)
        return (["iris-market-wallet", String(name)].filter { !$0.isEmpty } + [String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)]).joined(separator: "-")
    }
    /// Why a new backup can't be saved yet, once both passwords are typed.
    static func passwordProblem(_ password: String, _ repeated: String) -> String? {
        if repeated.isEmpty { return nil }
        if password.utf8.count < 12 { return "Use at least 12 characters." }
        return password == repeated ? nil : "The two passwords are not the same."
    }
    /// Why a backup did not open or could not take the place of the wallet here.
    static func restoreProblem(_ reason: String) -> String {
        func says(_ words: String...) -> Bool { words.contains { reason.range(of: $0, options: .caseInsensitive) != nil } }
        if says("belongs to another profile") { return "This backup belongs to another profile. Sign in with that profile first, then restore it here." }
        if says("password is incorrect") { return "That password doesn’t open this backup. Check it and try again." }
        if says("still in use") { return "The wallet on this device has been used, so it stays as it is." }
        if says("could not be checked for new money") { return "The wallet on this device could not be checked for new money first. Check your connection and try again." }
        if says("Invalid native wallet backup", "Unsupported wallet backup") { return "This file isn’t a wallet backup from Iris Market." }
        return "This backup could not be restored. Check the file and its password."
    }
    /// What to do first when a backup can't take the place of the wallet here.
    static func keeps(_ reason: String) -> String {
        switch reason {
        case "money": return "A backup takes the place of the wallet on this device, so this one has to be empty first. Send its money out, then restore the backup here."
        case "unfinished": return "A payment in this wallet isn’t finished yet. Take it back or wait until it has been used, then restore the backup here."
        default: return "This wallet may still hold the key to a protected order, so a backup can’t take its place. Restore the backup on another device."
        }
    }
    /// What checking a restored wallet found out. Amounts are already in words, or nil for nothing.
    static func checked(gone: String?, found: String?) -> String {
        ["Your wallet is checked and ready.", gone.map { "\($0) from the backup had already been used." }, found.map { "\($0) that came in after the backup is here too." }].compactMap { $0 }.joined(separator: " ")
    }
    static let emptyBackup = "There is no money left in this backup."
    static let elsewhere = "Money in a wallet on another phone or in a browser stays there until you move it here with a backup."
    static let unreachedBackup = "The money in this backup could not be reached. Check your connection and try again."
    /// What opening a browser's backup brought here. Amounts are already in words, or nil for nothing.
    static func collected(_ amount: String?, left: String?, locked: String? = nil, unfinished: Bool) -> String {
        var parts = [amount.map { $0 + " moved here from your browser wallet." } ?? (left != nil ? unreachedBackup : locked != nil ? "There is nothing to move from this backup." : emptyBackup)]
        if amount != nil, let left { parts.append(left + " could not be reached yet. Open the same backup again later.") }
        if let locked { parts.append(locked + " stays locked in a protected order until that order is settled.") }
        if unfinished { parts.append("The browser had not finished a payment. Open this backup in a browser to see it.") }
        return parts.joined(separator: " ")
    }
    /// Why somebody saves a backup file. `outside` names services that the words don't ask, `words` whether they cover this wallet.
    static func whyBackup(words: Bool, outside: [String]) -> String {
        if !words { return "A backup file brings your money back if you lose this device. Save a new one after you add or receive money." }
        if outside.isEmpty { return "Your 12 words bring this money back. A backup file is one more way, and also keeps the list of payments." }
        return "Your 12 words don’t find the money kept by \(outside.joined(separator: " and ")). A backup file brings it back, so save a new one after you add or receive money."
    }
    /// Why somebody writes the words down, naming only what they really bring back.
    static func wordsBring(orders: Bool, money: Bool) -> String {
        let things = ["name", "listings", "reviews"] + (orders ? ["orders"] : []) + (money ? ["money"] : [])
        return "Nobody can reset it for you. Your 12 words bring back your \(things.dropLast().joined(separator: ", ")) and \(things.last!)." + (orders ? "" : " You can keep a locked copy of your orders online too.")
    }
    static func backupOpens(words: Bool) -> String { "You can open it in the app or in a browser. The app opens it only for this profile, so keep your \(words ? "12 words" : "profile’s backup key") too." }
    /// What the twelve words brought from the person's other devices.
    static func fromWords(_ amount: String?, left: String?, silent: [String]) -> String {
        var parts: [String] = []
        if let amount { parts.append(amount + " came from your other devices.") }
        if let left { parts.append(left + " could not be moved yet. Try again later.") }
        if !silent.isEmpty { parts.append(silent.joined(separator: " and ") + " didn’t answer, so there may be more. Try again later.") }
        return parts.isEmpty ? "There is no money left on your other devices." : parts.joined(separator: " ")
    }
    /// The wallet session's messages in the words of this page.
    static func plain(_ message: String) -> String {
        let reclaimed = " reclaimed into this wallet."
        if message.hasSuffix(reclaimed) { return "You took back " + message.dropLast(reclaimed.count) + "." }
        switch message {
        case "Lightning payment confirmed by the mint.": return "Paid."
        case "Lightning payment is pending.": return "Your payment is on its way. Refresh later to see it arrive."
        case "No unredeemed funds were returned. Refresh to check this payment.": return "Nothing came back. Someone may have used the code already."
        case "Wallet restored. Stop using the original copy and refresh before spending.": return "Wallet restored. Don’t use the old one again."
        case "Could not read this Cashu token. Check that you copied the whole token.": return "This payment code could not be read. Check that you copied all of it."
        default: return message
        }
    }
}
