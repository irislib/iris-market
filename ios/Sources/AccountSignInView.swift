import SwiftUI

struct AccountSignInView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @State private var secret = ""
    @State private var signerLink = ""
    @State private var showsSigner = false
    @State private var initialOwner = ""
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
                        Image(systemName: "iphone.and.arrow.forward").font(.system(size: 40)).foregroundStyle(MarketTheme.green).padding(.top, 12)
                        Text("Link this device").font(.system(size: 24, weight: .semibold)).multilineTextAlignment(.center)
                        Text("Open this link on a device signed in to Iris Chat.").foregroundStyle(MarketTheme.muted).multilineTextAlignment(.center)
                        ShareLink(item: invitation) { Label("Share link", systemImage: "square.and.arrow.up") }.buttonStyle(PrimaryButton(fullWidth: true))
                        Button { MarketPlatform.copyToClipboard(invitation) } label: { Label("Copy link", systemImage: "doc.on.doc") }.buttonStyle(PrimaryButton(dark: false, fullWidth: true))
                        Text("Waiting for approval on your other device.").font(.footnote).foregroundStyle(MarketTheme.muted).multilineTextAlignment(.center)
                    } else if showsSigner {
                        IrisMark().frame(width: 48, height: 48)
                        Text("Connect remote signer").font(.system(size: 24, weight: .semibold)).multilineTextAlignment(.center)
                        SecureField("Signer connection link", text: $signerLink)
                            .marketNoAutocapitalization().autocorrectionDisabled().textFieldStyle(.plain).submitLabel(.go).focused($fieldFocused)
                            .onSubmit { submitSigner() }
                            .padding(.horizontal, 16).padding(.vertical, 14)
                            .background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 14))
                            .overlay(RoundedRectangle(cornerRadius: 14).stroke(MarketTheme.line, lineWidth: 1))
                        Button("Connect signer") { submitSigner() }
                            .buttonStyle(PrimaryButton(fullWidth: true)).disabled(signerLink.isEmpty || store.busy)
                        Button("Back") { fieldFocused = false; store.cancelSignerPairing(); showsSigner = false; signerLink = "" }
                            .font(.system(size: 15, weight: .semibold))
                            .frame(maxWidth: .infinity)
                    } else {
                        IrisMark().frame(width: 48, height: 48)
                        Text("Existing profile").font(.system(size: 26, weight: .semibold)).multilineTextAlignment(.center)
                        Button { store.beginDeviceLink() } label: { Label("Link this device", systemImage: "link") }.buttonStyle(PrimaryButton(fullWidth: true)).disabled(store.busy || store.demo)
                        Button { showsSigner = true } label: { Label("Remote signer", systemImage: "signature") }.buttonStyle(PrimaryButton(dark: false, fullWidth: true)).disabled(store.busy || store.demo)
                        HStack(spacing: 12) {
                            Rectangle().fill(MarketTheme.line).frame(height: 1)
                            Text("or sign in with your secret key").font(.footnote).foregroundStyle(MarketTheme.muted).fixedSize()
                            Rectangle().fill(MarketTheme.line).frame(height: 1)
                        }.padding(.vertical, 4)
                        SecureField("Secret key", text: $secret)
                            .marketNoAutocapitalization().autocorrectionDisabled().textContentType(.password).textFieldStyle(.plain).submitLabel(.go).focused($fieldFocused)
                            .onSubmit { submitSecret() }
                            .padding(.horizontal, 16).padding(.vertical, 14)
                            .background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 14))
                            .overlay(RoundedRectangle(cornerRadius: 14).stroke(MarketTheme.line, lineWidth: 1))
                            .accessibilityIdentifier("accountSecret")
                        Button { submitSecret() } label: {
                            Text("Sign in")
                        }.buttonStyle(PrimaryButton(dark: false, fullWidth: true)).disabled(secret.isEmpty || store.busy || store.demo).accessibilityIdentifier("accountSignIn")
                    }
                    MarketInlineError()
                }
                .frame(maxWidth: 380)
                .padding(.horizontal, 24).padding(.vertical, 32)
                .frame(maxWidth: .infinity)
            }.background(MarketTheme.paper).marketKeyboardDismissal().navigationTitle("Sign in").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { fieldFocused = false; store.closeDeviceLink(); dismiss() } } }
                .onDisappear { store.cancelSignerPairing() }
                .onAppear { initialOwner = store.snapshot.publicKey }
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
