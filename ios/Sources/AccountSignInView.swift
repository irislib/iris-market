import SwiftUI

struct AccountSignInView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @State private var secret = ""
    @State private var signerLink = ""
    @State private var showsSigner = false
    @State private var initialOwner = ""
    /// The key of the profile in use here should be saved first.
    @State private var leaving = false
    /// The profile in use here, which can come back with its key.
    @State private var current: String?
    @State private var profileHasWallet = false
    /// Approval on the other device has taken a while.
    @State private var late = false
    @FocusState private var fieldFocused: Bool
    private func submitSecret() {
        let trimmed = secret.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !store.busy, !store.demo else { return }
        fieldFocused = false
        store.signIn(secret: trimmed) { success in if success { secret = ""; dismiss() } }
    }
    private func submitSigner() {
        guard !signerLink.isEmpty, !store.busy else { return }
        fieldFocused = false
        store.signIn(signerLink: signerLink) { if $0 { signerLink = ""; dismiss() } }
    }
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    if let invitation = store.deviceLinkURL {
                        Image(systemName: "iphone.and.arrow.forward").marketFont(size: 40).foregroundStyle(MarketTheme.green).padding(.top, 12)
                        Text("Approve in Iris Chat").marketFont(size: 24, weight: .semibold).multilineTextAlignment(.center)
                        Text("In Iris Chat on your other device, choose “Link device” and paste this link.").foregroundStyle(MarketTheme.muted).multilineTextAlignment(.center)
                        ShareLink(item: invitation) { Label("Share link", systemImage: "square.and.arrow.up") }.buttonStyle(PrimaryButton(fullWidth: true))
                        Button { MarketPlatform.copyToClipboard(invitation) } label: { Label("Copy link", systemImage: "doc.on.doc") }.buttonStyle(PrimaryButton(dark: false, fullWidth: true))
                        // Nothing tells us that nobody is there, so say what else works instead of waiting in silence.
                        Text(late ? "No answer yet. Check that Iris Chat is open and online on your other device, or go back and use your backup key." : "Waiting for approval on your other device.").font(.footnote).foregroundStyle(late ? MarketTheme.ink : MarketTheme.muted).multilineTextAlignment(.center)
                            .task(id: invitation) { late = false; try? await Task.sleep(nanoseconds: 60_000_000_000); if !Task.isCancelled { late = true } }
                        Button("Back") { store.closeDeviceLink() }.marketFont(size: 15, weight: .semibold).frame(maxWidth: .infinity)
                    } else if leaving {
                        LeaveProfileView(name: current ?? "this profile") {
                            leaving = false
                            // Nobody can sign in again without the key.
                            if store.isOnlyKeyHere(hasWallet: profileHasWallet) { current = nil }
                        }
                    } else if showsSigner {
                        IrisMark().frame(width: 48, height: 48)
                        Text("Connect your signer app").marketFont(size: 24, weight: .semibold).multilineTextAlignment(.center)
                        SecureField("Link from your signer app", text: $signerLink)
                            .marketNoAutocapitalization().autocorrectionDisabled().textFieldStyle(.plain).submitLabel(.go).focused($fieldFocused)
                            .onSubmit { submitSigner() }
                            .onChange(of: signerLink) { [signerLink] in if PastedText.isSignerLink(signerLink, $0) { submitSigner() } }
                            .padding(.horizontal, 16).padding(.vertical, 14)
                            .background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 14))
                            .overlay(RoundedRectangle(cornerRadius: 14).stroke(MarketTheme.line, lineWidth: 1))
                        Button("Connect signer") { submitSigner() }
                            .buttonStyle(PrimaryButton(fullWidth: true)).disabled(signerLink.isEmpty || store.busy)
                        Button("Back") { fieldFocused = false; store.cancelSignerPairing(); showsSigner = false; signerLink = "" }
                            .marketFont(size: 15, weight: .semibold)
                            .frame(maxWidth: .infinity)
                    } else {
                        IrisMark().frame(width: 48, height: 48)
                        Text("Existing profile").marketFont(size: 26, weight: .semibold).multilineTextAlignment(.center)
                        SecureField("Backup key", text: $secret)
                            .marketNoAutocapitalization().autocorrectionDisabled().textContentType(.password).textFieldStyle(.plain).submitLabel(.go).focused($fieldFocused)
                            .onSubmit { submitSecret() }
                            .onChange(of: secret) { if PastedText.isKey($0) { submitSecret() } }
                            .padding(.horizontal, 16).padding(.vertical, 14)
                            .background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 14))
                            .overlay(RoundedRectangle(cornerRadius: 14).stroke(MarketTheme.line, lineWidth: 1))
                            .accessibilityIdentifier("accountSecret")
                        if let current { Text("The wallet and orders of \(current) stay on this device. Sign in as \(current) again to open them.").font(.footnote).foregroundStyle(MarketTheme.muted).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("profileStays") }
                        Text("On the device you already use, open the menu, then Settings, and choose “Back up your profile”. In a browser, open your profile, choose “Edit profile”, then “Back up your profile”. Other apps call it a secret or private key.").font(.footnote).foregroundStyle(MarketTheme.muted).fixedSize(horizontal: false, vertical: true)
                        Button { submitSecret() } label: {
                            Text("Sign in")
                        }.buttonStyle(PrimaryButton(fullWidth: true)).disabled(secret.isEmpty || store.busy || store.demo).accessibilityIdentifier("accountSignIn")
                        HStack(spacing: 12) {
                            Rectangle().fill(MarketTheme.line).frame(height: 1)
                            Text("Other ways to sign in").font(.footnote).foregroundStyle(MarketTheme.muted).fixedSize()
                            Rectangle().fill(MarketTheme.line).frame(height: 1)
                        }.padding(.vertical, 4)
                        Button { store.beginDeviceLink() } label: { Label("Approve in Iris Chat", systemImage: "link") }.buttonStyle(PrimaryButton(dark: false, fullWidth: true)).disabled(store.busy || store.demo)
                        Button { showsSigner = true } label: { Label("Signer app", systemImage: "signature") }.buttonStyle(PrimaryButton(dark: false, fullWidth: true)).disabled(store.busy || store.demo)
                    }
                    MarketInlineError()
                }
                .frame(maxWidth: 380)
                .padding(.horizontal, 24).padding(.vertical, 32)
                .frame(maxWidth: .infinity)
            }.background(MarketTheme.paper).marketKeyboardDismissal().navigationTitle("Sign in").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { fieldFocused = false; store.closeDeviceLink(); dismiss() } } }
                .onDisappear { store.cancelSignerPairing(); store.alert = nil }
                .task {
                    guard initialOwner.isEmpty else { return }
                    let owner = store.snapshot.publicKey
                    initialOwner = owner
                    let hasWallet = (try? await store.checkHasWallet()) ?? false
                    guard !Task.isCancelled, store.snapshot.publicKey == owner else { return }
                    profileHasWallet = hasWallet
                    leaving = store.isOnlyKeyHere(hasWallet: hasWallet)
                    if store.isProfileInUse(hasWallet: hasWallet) { current = store.snapshot.people[owner]?.displayName ?? "this profile" }
                }
                .onChange(of: store.snapshot.publicKey) { owner in if !initialOwner.isEmpty && owner != initialOwner { dismiss() } }
                .task(id: store.deviceLinkURL) {
                    while store.deviceLinkURL != nil && !Task.isCancelled {
                        store.pollDeviceLink()
                        try? await Task.sleep(nanoseconds: 4_000_000_000)
                    }
                }
        }
    }
}
