import SwiftUI

/// The twelve words that a profile was made from. They stay in secure storage, apart from everything else.
enum RecoveryWords {
    private static func account(_ owner: String) -> String { "recovery.words.\(owner)" }
    static func read(_ owner: String) throws -> String? { try SecureStore.read(account(owner)) }
    static func save(_ words: String, owner: String) throws {
        try SecureStore.write(words, account: account(owner))
        guard try read(owner) == words else { throw WalletCredentials.Failure.secureWrite }
    }
    /// A new profile. Its words are kept before its key, so there is never a key whose words were lost.
    static func newProfile() throws -> String {
        let words = try newRecoveryWords(), secret = try profileSecretFromWords(words: words)
        try save(words, owner: publicKeyForSecret(secret: secret))
        return secret
    }
}

extension MarketStore {
    /// The words of the profile that is open, and whether they also bring back the money that is on this device.
    func loadRecoveryWords() async throws -> (words: String, money: Bool)? {
        guard !demo, ready else { return nil }
        let owner = snapshot.publicKey
        return try await Task.detached(priority: .userInitiated) {
            guard let words = try RecoveryWords.read(owner) else { return nil }
            let device = try WalletCredentials.device(of: owner)
            let seed = try SecureStore.read(WalletCredentials.account(owner: owner, device: device))
            return (words, try seed == nil || seed == recoveryWalletSeed(words: words, ownerPublicKey: owner, devicePublicKey: device))
        }.value
    }
    /// This profile was brought here with its words, so another device may still hold its money.
    var asksForLostDevice: Bool { hasRecoveryWords && !wordsMadeHere && !LostDevice.answered(snapshot.publicKey) }
}

/// Whether this person said what became of their other device, remembered on this device only.
enum LostDevice {
    private static func key(_ owner: String) -> String { "market.lostDevice." + owner }
    static func answered(_ owner: String) -> Bool { UserDefaults.standard.bool(forKey: key(owner)) }
    static func answer(_ owner: String) { UserDefaults.standard.set(true, forKey: key(owner)) }
}

/// Shows the words, and lets the person check what they wrote down by typing two of them.
struct RecoveryWordsView: View {
    let words: [String]
    let money: Bool
    let saved: Bool
    let done: () -> Void
    @State private var checking = false
    @State private var copied = false
    @State private var typed = ["", ""]
    @State private var error: String?
    @FocusState private var field: Int?
    @Environment(\.dynamicTypeSize) private var textSize
    private var asked: [Int] { recoveryWordsToCheck().map(Int.init) }
    private func right(_ index: Int) -> Bool { typed[index].trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == words[asked[index]] }

    var body: some View {
        if checking { check } else { list }
    }
    @ViewBuilder private var list: some View {
        Text((money ? "These words bring your profile and your money back on any device." : "These words bring your profile back on any device.") + (saved ? "" : " Write them on paper, in this order. Nobody can reset them for you."))
            .marketFont(size: 17).fixedSize(horizontal: false, vertical: true)
        // A word that breaks in two is hard to copy.
        LazyVGrid(columns: [GridItem(textSize.isAccessibilitySize ? .flexible() : .adaptive(minimum: 132), alignment: .leading)], alignment: .leading, spacing: 12) {
            ForEach(Array(words.enumerated()), id: \.offset) { index, word in
                HStack(spacing: 8) {
                    Text("\(index + 1)").marketFont(size: 14).foregroundStyle(MarketTheme.muted).frame(minWidth: 20, alignment: .trailing)
                    Text(word).marketFont(size: 17, weight: .semibold).lineLimit(1).minimumScaleFactor(0.6)
                }.accessibilityElement(children: .combine)
            }
        }.padding(18).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 18)).accessibilityIdentifier("recoveryWords")
        if !saved { Button("I wrote them down") { checking = true; error = nil; field = 0 }.buttonStyle(PrimaryButton(fullWidth: true)).accessibilityIdentifier("wroteWordsDown") }
        Button(copied ? "Copied. Copy again" : "Copy") { MarketPlatform.copyPaymentToClipboard(words.joined(separator: " ")); copied = true }.buttonStyle(PrimaryButton(dark: false, fullWidth: true))
        if copied { Text("Paste them somewhere safe now. They leave the clipboard in two minutes.").marketFont(size: 13).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true) }
        Text("Whoever has these words can use your profile\(money ? " and your money" : ""), so never share them.\(money ? "" : " Money has its own backup. Find it in Wallet.")")
            .marketFont(size: 13).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
    }
    @ViewBuilder private var check: some View {
        Text("Type two of the words from what you wrote down.").marketFont(size: 17).fixedSize(horizontal: false, vertical: true)
        ForEach([0, 1], id: \.self) { index in
            TextField("Word \(asked[index] + 1)", text: $typed[index]).marketField().marketNoAutocapitalization().autocorrectionDisabled()
                .submitLabel(index == 0 ? .next : .done).focused($field, equals: index).accessibilityIdentifier("checkWord\(index)")
                .onSubmit { if index == 0 { field = 1 } else { finish() } }
        }
        // The second right word finishes it.
        .onChange(of: typed) { _ in error = nil; if right(0) && right(1) { finish() } }
        if let error { Text(error).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
        Button("Done") { finish() }.buttonStyle(PrimaryButton(fullWidth: true)).disabled(typed.contains(""))
        Button("Show the words") { checking = false; error = nil }.marketFont(size: 15, weight: .semibold)
    }
    private func finish() {
        if right(0) && right(1) { field = nil; done() }
        else { error = "Word \(asked[right(0) ? 1 : 0] + 1) is different on your paper. Look at the words again." }
    }
}
