import SwiftUI

/// Whether this person has saved their profile's key, remembered on this device only.
enum ProfileBackupReminder {
    private static func key(_ owner: String) -> String { "market.profileBackup." + owner }
    /// Asks again a week after "Later", and never once it is saved.
    static func due(_ owner: String, now: Double = Date().timeIntervalSince1970) -> Bool { now >= UserDefaults.standard.double(forKey: key(owner)) }
    static func later(_ owner: String) { UserDefaults.standard.set(Date().timeIntervalSince1970 + 7 * 86_400, forKey: key(owner)) }
    static func isSaved(_ owner: String) -> Bool { UserDefaults.standard.double(forKey: key(owner)) == .greatestFiniteMagnitude }
    static func saved(_ owner: String) { UserDefaults.standard.set(Double.greatestFiniteMagnitude, forKey: key(owner)) }
}

/// Saves the only way back into a profile that no company can reset.
struct ProfileBackupView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @State private var copied = false
    @State private var error: String?
    @State private var found: (words: String, money: Bool)?
    var body: some View {
        MarketNavigationContainer {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if store.hasRecoveryWords {
                        if let found {
                            RecoveryWordsView(words: found.words.components(separatedBy: " "), money: found.money, saved: ProfileBackupReminder.isSaved(store.snapshot.publicKey)) {
                                ProfileBackupReminder.saved(store.snapshot.publicKey); dismiss()
                            }
                        }
                        if let error { Text(error).foregroundStyle(.red) }
                        if let copy = store.snapshot.serverCopy { ServerCopyView(copy: copy) }
                        Button(copied ? "Copied" : "Copy a key for other apps") { copy() }.marketFont(size: 15, weight: .semibold).accessibilityIdentifier("copyProfileBackup")
                    } else {
                    Image(systemName: "key.fill").marketFont(size: 30).foregroundStyle(MarketTheme.green)
                    Text("This key is the only way back into your profile on another device. Nobody can reset it for you.").marketFont(size: 17).fixedSize(horizontal: false, vertical: true)
                    Text("Anyone who has it can act as you. Keep it somewhere private, such as a password manager.").foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                    Button(copied ? "Copied" : "Copy backup key") { copy() }.buttonStyle(PrimaryButton(dark: !copied, fullWidth: true)).accessibilityIdentifier("copyProfileBackup")
                    // Always here, so nothing moves once the key is copied.
                    Text("Then paste it somewhere safe. It leaves the clipboard in two minutes.").marketFont(size: 13).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                    Button("I saved it") { ProfileBackupReminder.saved(store.snapshot.publicKey); dismiss() }.buttonStyle(PrimaryButton(dark: copied, fullWidth: true)).disabled(!copied).opacity(copied ? 1 : 0.45).accessibilityIdentifier("profileBackupSaved")
                    if let error { Text(error).foregroundStyle(.red) }
                    Text("The key doesn’t bring back your orders. To keep a copy of those, sign in on a second device too. Money in your wallet has its own backup. Find it in Wallet.").marketFont(size: 13).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                    }
                }.padding(24).frame(maxWidth: 560, alignment: .leading).frame(maxWidth: .infinity)
            }.background(MarketTheme.paper).foregroundStyle(MarketTheme.ink)
                .navigationTitle(store.hasRecoveryWords ? "Your 12 words" : "Back up your profile").marketInlineTitle()
                .task {
                    guard store.hasRecoveryWords, found == nil else { return }
                    do { found = try await store.loadRecoveryWords() } catch { self.error = marketErrorMessage(error) }
                }
                .onDisappear { found = nil }
                .toolbar { ToolbarItem(placement: .cancellationAction) { MarketDoneButton { dismiss() } } }
        }
    }
    private func copy() {
        let owner = store.snapshot.publicKey
        Task {
            do {
                guard let key = try await store.loadProfileBackupKey() else {
                    if store.snapshot.publicKey == owner { error = "This profile’s key is kept by your signer or another device." }
                    return
                }
                guard store.snapshot.publicKey == owner else { return }
                MarketPlatform.copyPaymentToClipboard(key); copied = true; error = nil
            } catch {
                if store.snapshot.publicKey == owner { self.error = marketErrorMessage(error) }
            }
        }
    }
}

/// Comes before another profile takes this one's place while its key was never saved.
struct LeaveProfileView: View {
    @EnvironmentObject private var store: MarketStore
    let name: String
    /// The key is saved, or the person goes on without it.
    let answered: () -> Void
    @State private var backup = false
    @State private var confirming = false
    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "key.fill").marketFont(size: 36).foregroundStyle(MarketTheme.green)
            Text(store.hasRecoveryWords ? "Save the 12 words of \(name) first" : "Save the key to \(name) first").marketFont(size: 24, weight: .semibold).multilineTextAlignment(.center)
            Text("The money, orders and messages of \(name) stay on this device, but only \(store.hasRecoveryWords ? "these words open" : "this key opens") them again. Nobody can reset it for you.").foregroundStyle(MarketTheme.muted).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
            Button(store.hasRecoveryWords ? "Show the words" : "Save the key") { backup = true }.buttonStyle(PrimaryButton(fullWidth: true)).accessibilityIdentifier("leaveBackUp")
            Button(store.hasRecoveryWords ? "Continue without them" : "Continue without it") { confirming = true }.marketFont(size: 15, weight: .semibold).accessibilityIdentifier("leaveWithoutKey")
        }
        .marketPage(isPresented: $backup, onDismiss: { if ProfileBackupReminder.isSaved(store.snapshot.publicKey) { answered() } }) { ProfileBackupView().marketSheetScope() }
        .alert("Leave \(name) for good?", isPresented: $confirming) {
            Button(store.hasRecoveryWords ? "Leave without the words" : "Leave without the key", role: .destructive) { answered() }
            Button("Cancel", role: .cancel) {}
        } message: { Text("Once you use another profile, you can’t come back to this one. Any money in its wallet is lost to you.") }
    }
}

/// Shown to someone who has something to lose and has not saved their key yet.
struct ProfileBackupReminderCard: View {
    @EnvironmentObject private var store: MarketStore
    /// The person backed up, or put it off.
    let answered: () -> Void
    @State private var open = false
    /// The words also bring back the money that is here.
    @State private var money = false
    private var reminder: String {
        if store.hasRecoveryWords { return WalletWords.wordsBring(orders: store.snapshot.serverCopy?.on == true, money: money) }
        return "Nobody can reset it for you. A backup brings back your name, listings and reviews, but not your orders. \(store.snapshot.deviceHistory == nil ? "Sign in on a second device to keep a copy of those. " : "")Money has its own backup in Wallet."
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(money ? "Don’t lose your profile and money" : "Don’t lose your profile", systemImage: "key.fill").marketFont(size: 16, weight: .semibold)
            Text(reminder).marketFont(size: 14).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button(store.hasRecoveryWords ? "Save my 12 words" : "Back up") { open = true }.buttonStyle(PrimaryButton()).accessibilityIdentifier("backUpProfile")
                Button("Later") { ProfileBackupReminder.later(store.snapshot.publicKey); answered() }.buttonStyle(PrimaryButton(dark: false))
            }
        }.padding(18).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
            .marketPage(isPresented: $open, onDismiss: answered) { ProfileBackupView().marketSheetScope() }
            .task(id: store.snapshot.publicKey) { money = (try? await store.loadRecoveryWords())??.money == true }
    }
}

/// Offers notifications to someone who has orders to hear about.
struct NotificationOfferCard: View {
    @EnvironmentObject private var store: MarketStore
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Hear about your orders", systemImage: "bell.fill").marketFont(size: 16, weight: .semibold)
            Text("Get a notification when an order changes or somebody writes to you, also when the app is closed.").marketFont(size: 14).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 10) {
                Button("Turn on") { store.setPushEnabled(true) }.buttonStyle(PrimaryButton()).accessibilityIdentifier("turnOnNotifications")
                Button("Not now") { store.declineNotifications() }.buttonStyle(PrimaryButton(dark: false))
            }
        }.padding(18).frame(maxWidth: .infinity, alignment: .leading).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 20))
    }
}
