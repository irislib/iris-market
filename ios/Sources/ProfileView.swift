import SwiftUI

struct ProfileView: View {
    @EnvironmentObject private var store: MarketStore
    @AppStorage("market.appearance") private var appearance = "system"
    @AppStorage(MapStorageSettings.key) private var mapCacheMiB = 512
    @State private var mapCleared = false
    @State private var aiSettings = false
    @State private var signIn = false
    @State private var renaming = false
    @State private var publicProfile = false
    @State private var connectionSettings = false
    @State private var transport = false
    @State private var wallet = false
    @State private var backup = false
    /// This device holds the profile's own key.
    private var canBackUp: Bool { store.ready && store.hasBackupKey }
    /// What others call this person, once there is a profile that this device can change.
    private var ownName: String? {
        guard store.ready, !store.demo, store.snapshot.canSign, store.snapshot.profileNameRequired != true else { return nil }
        return (store.snapshot.people[store.snapshot.publicKey] ?? .unnamed(store.snapshot.publicKey)).displayName
    }
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 25) {
                Text("Settings").marketFont(size: 30, weight: .medium).tracking(-1).foregroundStyle(MarketTheme.ink)
                VStack(spacing: 0) {
                    // A profile already exists here; this opens setup for a fresh one or switches to another key.
                    profileRow(store.snapshot.profileNameRequired == true ? "Set up profile" : "Use another profile", symbol: "person.crop.circle.badge.checkmark") { signIn = true }.disabled(store.demo)
                    Divider().padding(.leading, 61)
                    if let ownName {
                        profileRow("Your name", subtitle: ownName, symbol: "pencil") { renaming = true }.accessibilityIdentifier("profileNameRow")
                        Divider().padding(.leading, 61)
                    }
                    if canBackUp {
                        profileRow("Back up your profile", subtitle: "The only way back in if you lose this device", symbol: "key.fill") { backup = true }.accessibilityIdentifier("profileBackupRow")
                        Divider().padding(.leading, 61)
                    }
                    profileRow("Wallet", subtitle: "Pay, get paid and add money", symbol: "wallet.pass.fill") { wallet = true }.accessibilityIdentifier("walletSettingsRow")
                    Divider().padding(.leading, 61)
                    profileRow("Transport", subtitle: "Find work, manage jobs and offer your service", symbol: "car.fill") { transport = true }.accessibilityIdentifier("transportWorkspace")
                    Divider().padding(.leading, 61)
                    profileRow("My listings", symbol: "person.crop.circle.fill") { publicProfile = true }
                    Divider().padding(.leading, 61)
                    profileRow("AI settings", subtitle: store.snapshot.settings.ai.enabled ? (store.aiSearchEnabled ? "Enabled" : "Unavailable") : "Disabled", symbol: "sparkles") { aiSettings = true }.accessibilityIdentifier("aiSettingsRow")
                    Divider().padding(.leading, 61)
                    profileRow("Connections & profile", symbol: "point.3.connected.trianglepath.dotted") { connectionSettings = true }
                }.background(MarketTheme.surface.opacity(0.75), in: RoundedRectangle(cornerRadius: 23))
                #if os(iOS)
                if NativePushStorage.configured {
                    Toggle("Notifications",isOn:Binding(get:{store.pushEnabled},set:{store.setPushEnabled($0)})).disabled(store.demo || store.snapshot.profileNameRequired == true)
                }
                #endif
                VStack(alignment: .leading, spacing: 14) {
                    Label("Home suggestions", systemImage: "sparkles").marketFont(size: 14, weight: .semibold).foregroundStyle(MarketTheme.ink)
                    Toggle("Personalize Home from your activity", isOn: Binding(get: { store.snapshot.settings.personalizeHome }, set: { value in var settings = store.snapshot.settings; settings.personalizeHome = value; store.saveSettings(settings, key: "", replaceKey: false) }))
                        .accessibilityIdentifier("personalizeHomeToggle")
                    let personalSummary = store.snapshot.personalHome ?? PersonalHomeSummary(stage: "insufficient-data", engaged: 0, purchases: 0, categories: 0, trainMs: 0, hasData: false)
                    Text(personalSummary.statusText(enabled: store.snapshot.settings.personalizeHome))
                        .marketFont(size: 12)
                        .foregroundStyle(MarketTheme.muted)
                        .accessibilityIdentifier("personalizeHomeStatus")
                    if personalSummary.hasData {
                        Button("Reset learned taste") { store.resetPersonalization() }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("resetLearnedTaste")
                    }
                }.padding(20).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 23)).disabled(store.busy)
                VStack(alignment: .leading, spacing: 14) {
                    Text("Message receipts").marketFont(size: 14, weight: .semibold)
                    Toggle("Send delivery receipts", isOn: Binding(get: { store.snapshot.settings.sendDeliveryReceipts }, set: { value in var settings = store.snapshot.settings; settings.sendDeliveryReceipts = value; store.saveSettings(settings, key: "", replaceKey: false) }))
                    Toggle("Send read receipts", isOn: Binding(get: { store.snapshot.settings.sendReadReceipts }, set: { value in var settings = store.snapshot.settings; settings.sendReadReceipts = value; store.saveSettings(settings, key: "", replaceKey: false) }))
                }.padding(20).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 23)).disabled(store.demo || store.busy)
                if #available(iOS 18, macOS 15, *) { MarketTranslationSettings() }
                DisplayCurrencyPicker(store: store).pickerStyle(.menu)
                VStack(alignment: .leading, spacing: 14) {
                    Label("Appearance", systemImage: "circle.lefthalf.filled").marketFont(size: 14, weight: .semibold).foregroundStyle(MarketTheme.ink)
                    Picker("Appearance", selection: $appearance) {
                        ForEach(MarketAppearance.allCases, id: \.rawValue) { option in Text(option.label).tag(option.rawValue) }
                    }.pickerStyle(.segmented).accessibilityIdentifier("appearancePicker")
                }.padding(20).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 23))
                VStack(alignment: .leading, spacing: 14) {
                    Label("Map storage", systemImage: "map.fill").marketFont(size: 14, weight: .semibold).foregroundStyle(MarketTheme.ink)
                    Picker("Storage limit", selection: $mapCacheMiB) {
                        ForEach(MapStorageSettings.cacheOptions, id: \.self) { limit in Text("\(limit) MB").tag(limit) }
                    }.pickerStyle(.segmented).onChange(of: mapCacheMiB) { _ in mapCleared = false }
                    Button("Clear downloaded maps") {
                        MapStorageSettings.clearDownloadedMaps { mapCleared = true }
                    }.buttonStyle(.bordered)
                    Text(mapCleared ? "Downloaded maps cleared." : "Map files download on demand. Markers show approximate locations shared by authors.")
                        .font(.caption).foregroundStyle(MarketTheme.muted)
                }.padding(20).background(MarketTheme.surface, in: RoundedRectangle(cornerRadius: 23))
                MarketplaceFeatureFlags()
                MarketUpdatesView(preview: store.demo)
                if store.demo { Label("Preview mode uses sample listings and stays offline.", systemImage: "eye").marketFont(size: 12).foregroundStyle(MarketTheme.muted) }
            }.padding(23)
        }.marketPage(isPresented: $wallet) { WalletView().marketSheetScope() }
            .marketPage(isPresented: $backup) { ProfileBackupView().marketSheetScope() }
            .marketPage(isPresented: $transport) { CourierWorkspaceView().marketSheetScope() }
            .sheet(isPresented: $signIn) { if store.snapshot.profileNameRequired == true { ProfileNameEntryView().marketSheetFrame() } else { AccountSignInView().marketSheetScope().marketSheetFrame() } }
            .sheet(isPresented: $renaming) { ProfileNameEntryView(current: ownName ?? "").marketSheetFrame() }
            .marketPage(isPresented: $aiSettings) { AISettingsView(settings: store.snapshot.settings).marketSheetScope() }
            .marketPage(isPresented: $publicProfile) { AuthorProfileView(author: store.snapshot.publicKey).marketSheetScope() }
            .marketPage(isPresented: $connectionSettings) { ConnectionSettingsView(settings: store.snapshot.settings).marketSheetScope() }
    }
    private func profileRow(_ title: String, subtitle: String? = nil, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 13) {
                Image(systemName: symbol).marketFont(size: 20).foregroundStyle(MarketTheme.green).frame(width: 31)
                VStack(alignment: .leading, spacing: 5) { Text(title).marketFont(size: 14, weight: .semibold).foregroundStyle(MarketTheme.ink); if let subtitle { Text(subtitle).marketFont(size: 11).foregroundStyle(MarketTheme.muted) } }
                Spacer(); Image(systemName: "chevron.right").marketFont(size: 10, weight: .bold).foregroundStyle(MarketTheme.muted)
            }.padding(.horizontal, 18).padding(.vertical, 22).contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

struct AISettingsView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @State var settings: MarketSettings
    @State private var apiKey = ""
    @State private var saved = NativeAutosaveState<MarketSettings>()
    @State private var presetID = "custom"
    @State private var customModel = false
    @State private var initialized = false
    @State private var owner = ""
    @State private var aiIntentEpoch = 0
    @State private var autosave: Task<Void, Never>?
    @State private var keyLoadTask: Task<Void, Never>?
    @State private var testInput = NativeAITestInput()
    private enum TestField: Hashable { case query, listing }
    @FocusState private var testField: TestField?
    private var preset: NativeAIProvider { NativeAIProvider.presets.first { $0.id == presetID }! }
    private var local: Bool { settings.ai.provider == "apple" }
    private var canSave: Bool {
        if !settings.ai.enabled || local { return true }
        guard let url = URL(string: settings.ai.baseUrl), ["https", "http"].contains(url.scheme ?? ""), url.host != nil else { return false }
        return !settings.ai.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    var body: some View {
        MarketNavigationContainer {
            Form {
                Section("Messages") {
                    ChatTimerControl()
                    if let declined = store.snapshot.deviceHistory?.declined, !declined.isEmpty {
                        Button { store.shareHistory(with: declined, true) } label: { Label("Send earlier orders and messages to your other \(declined.count == 1 ? "device" : "devices")", systemImage: "laptopcomputer.and.iphone") }.disabled(store.busy).accessibilityIdentifier("sendHistory")
                    }
                }
                Section {
                    Toggle("AI search", isOn: $settings.ai.enabled).accessibilityIdentifier("enableAI")
                    if !local && NativeAIReadiness.canSelectLocalOnTap(provider: settings.ai.provider, model: settings.ai.model, endpoint: settings.ai.baseUrl), let reason = store.appleAIUnavailableReason {
                        Text("Apple on-device: \(reason)").font(.caption).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("appleAIAvailability")
                    }
                    if store.demo && !local { Text("Preview stays offline. Remote AI search is unavailable here.").font(.caption).foregroundStyle(MarketTheme.muted) }
                    Picker("Provider", selection: $presetID) {
                        ForEach(NativeAIProvider.presets.filter { ["apple", "systemone"].contains($0.id) }) { Text($0.label).tag($0.id) }
                        Section("Other providers") { ForEach(NativeAIProvider.presets.filter { !["apple", "systemone"].contains($0.id) }) { Text($0.label).tag($0.id) } }
                    }.pickerStyle(.menu)
                    if local {
                        if let reason = store.appleAIUnavailableReason {
                            if settings.ai.enabled { Text("AI search will be ready when Apple Intelligence is available.").font(.caption).foregroundStyle(MarketTheme.muted) }
                            Text(reason).font(.caption).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("appleAIAvailability") }
                        else { Label("Ready on this device", systemImage: "checkmark.circle.fill").font(.caption).foregroundStyle(MarketTheme.green).accessibilityIdentifier("appleAIAvailability") }
                    } else {
                        if presetID == "custom" || presetID == "ollama" {
                            TextField("Service URL", text: $settings.ai.baseUrl).marketNoAutocapitalization().autocorrectionDisabled().marketURLKeyboard()
                        }
                        if !preset.models.isEmpty {
                            Picker("Model", selection: Binding(get: { customModel ? "__custom" : settings.ai.model }, set: { value in customModel = value == "__custom"; if !customModel { settings.ai.model = value } })) {
                                ForEach(preset.models, id: \.id) { Text($0.label).tag($0.id) }
                                Text("Custom model").tag("__custom")
                            }.pickerStyle(.menu)
                        }
                        if customModel || preset.models.isEmpty { TextField("Model name", text: $settings.ai.model).marketNoAutocapitalization().autocorrectionDisabled() }
                        if settings.ai.provider != "ollama" {
                            SecureField("API key", text: Binding(get: { apiKey }, set: { keyLoadTask?.cancel(); apiKey = $0; store.clearAITest(); saved.keyChanged(); scheduleSave() })).marketNoAutocapitalization().autocorrectionDisabled()
                            if let value = preset.keyURL, let url = URL(string: value) { Link(presetID == "systemone" ? "Service details" : "Get an API key", destination: url) }
                        }
                        Text(settings.ai.provider == "ollama" ? "Sends your search and public listing text to your Ollama server. Install the selected model on that server first." : "Sends your search and public listing text to this provider.").font(.caption).foregroundStyle(MarketTheme.muted)
                        if let value = preset.infoURL, let url = URL(string: value) { Link(presetID == "gemini" ? "Provider terms" : "Models and usage", destination: url).font(.caption) }
                    }
                    TextField("Test search", text: $testInput.query).focused($testField, equals: .query).accessibilityIdentifier("aiTestQuery")
                    TextField("Example listing", text: $testInput.listing, axis: .vertical).lineLimit(2...5).focused($testField, equals: .listing).accessibilityIdentifier("aiTestListing")
                    Text("Use sample text. This test does not change your feed.").font(.caption).foregroundStyle(MarketTheme.muted)
                    HStack {
                        Button("Test") { testField = nil; save { if $0 { store.testAI(testInput) } } }.accessibilityIdentifier("aiSandboxTest")
                            .disabled(store.busy || store.aiTestBusy || !canSave || testInput.validationError != nil || (store.demo && !local) || !NativeAIReadiness.canEnable(provider: settings.ai.provider, model: settings.ai.model, endpoint: settings.ai.baseUrl, localAvailable: store.appleAIUnavailableReason == nil))
                        if store.aiTestBusy { Text("Testing…").font(.caption); Button("Stop") { store.clearAITest() }.accessibilityIdentifier("aiSandboxStop") }
                    }
                    if let result = store.aiTestResult {
                        Text(result.summary(providerLabel: preset.label)).font(.caption).accessibilityIdentifier("aiSandboxResult")
                        if let error = result.error { Text(error).font(.caption).foregroundStyle(MarketTheme.muted) }
                    }
                    if let error = store.aiTestError { Text(error).font(.caption).foregroundStyle(MarketTheme.muted).accessibilityIdentifier("aiSandboxError") }
                    if let progress = store.localAIProgress { HStack { Text(progress).font(.caption); Spacer(); Button("Stop") { store.cancelLocalAI() } } }
                    MarketInlineError()
                }
            }.scrollContentBackground(.hidden).background(MarketTheme.paper).marketKeyboardDismissal().navigationTitle("AI search").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .confirmationAction) { MarketDoneButton { save(); dismiss() } } }
                .onAppear {
                    owner = store.snapshot.publicKey; aiIntentEpoch = store.aiIntentEpoch; store.aiPreferencesEditing = true; store.refreshAIAvailability(); store.clearAITest()
                    presetID = NativeAIProvider.matching(settings.ai).id
                    customModel = !preset.models.contains { $0.id == settings.ai.model }
                    loadKey(); saved.reset(settings); initialized = true
                }
                .onChange(of: presetID) { value in
                    guard initialized, let choice = NativeAIProvider.presets.first(where: { $0.id == value }) else { return }
                    settings.ai.provider = choice.provider; settings.ai.baseUrl = choice.endpoint
                    settings.ai.model = choice.models.first?.id ?? ""; customModel = choice.models.isEmpty
                    loadKey(); scheduleSave()
                }
                .onChange(of: settings.ai.baseUrl) { _ in if initialized { scheduleLoadKey() } }
                .onChange(of: testInput) { _ in store.clearAITest() }
                .onChange(of: settings) { _ in if initialized { store.clearAITest(); scheduleSave() } }
                .onDisappear { keyLoadTask?.cancel(); store.clearAITest(); autosave?.cancel(); save(); store.aiPreferencesEditing = false }
        }
    }
    private func loadKey() {
        keyLoadTask?.cancel()
        saved.keyLoaded()
        if store.demo { apiKey = ""; return }
        let account = SecureStore.aiAccount(settings.ai)
        keyLoadTask = Task {
            let loaded = await Task.detached(priority: .userInitiated) {
                (try? SecureStore.read(account)) ?? ""
            }.value
            guard !Task.isCancelled, SecureStore.aiAccount(settings.ai) == account else { return }
            saved.keyLoaded()
            apiKey = loaded
        }
    }
    private func scheduleLoadKey() {
        keyLoadTask?.cancel()
        if store.demo { saved.keyLoaded(); apiKey = ""; return }
        let account = SecureStore.aiAccount(settings.ai)
        keyLoadTask = Task {
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard !Task.isCancelled else { return }
            let loaded = await Task.detached(priority: .userInitiated) {
                (try? SecureStore.read(account)) ?? ""
            }.value
            guard !Task.isCancelled, SecureStore.aiAccount(settings.ai) == account else { return }
            saved.keyLoaded()
            apiKey = loaded
        }
    }
    private func scheduleSave() {
        autosave?.cancel()
        autosave = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 650_000_000)
            guard !Task.isCancelled else { return }; save()
        }
    }
    private func save(completion: ((Bool) -> Void)? = nil) {
        autosave?.cancel()
        guard initialized, canSave, owner == store.snapshot.publicKey else { completion?(false); return }
        guard saved.needsSave(settings) else { completion?(true); return }
        let submitted = saved.submit(settings)
        var committedEpoch = aiIntentEpoch
        let scheduledEpoch = store.saveSettings(submitted.value, key: apiKey, replaceKey: submitted.replaceKey, expectedAIIntent: aiIntentEpoch) { success in
            saved.complete(submitted, success: success)
            if success { aiIntentEpoch = max(aiIntentEpoch, committedEpoch) }
            completion?(success)
        }
        if let scheduledEpoch { committedEpoch = scheduledEpoch }
    }
}

struct ConnectionSettingsView: View {
    @EnvironmentObject private var store: MarketStore
    @Environment(\.dismiss) private var dismiss
    @State var settings: MarketSettings
    @State private var servers = ""
    var body: some View {
        MarketNavigationContainer {
            Form {
                Section("Your profile") {
                    LabeledContent("Identity", value: store.demo ? "Preview profile" : "Stored securely on this device")
                    Button { MarketPlatform.copyToClipboard(store.snapshot.publicKey) } label: { Label("Copy profile ID", systemImage: "doc.on.doc") }
                    if store.snapshot.needsChatDeviceApproval == true {
                        Button(store.snapshot.approvingChatDevice == true ? "Registering chat device…" : "Publish chat device registration") {
                            store.command(["type": "approve_chat_device"])
                        }
                        .disabled(store.snapshot.approvingChatDevice == true)
                        Text("Optional for older chat apps that look up a signed device list.").font(.caption).foregroundStyle(MarketTheme.muted)
                    }
                }
                Section("Photos") {
                    Toggle("Load photos privately", isOn: $settings.imageProxy.enabled)
                    if settings.imageProxy.enabled {
                        TextField("Go-between address", text: $settings.imageProxy.url).marketNoAutocapitalization().autocorrectionDisabled().marketURLKeyboard()
                    }
                    Text("Photos come smaller and through a go-between, so the sites that keep them don’t see you.").font(.caption).foregroundStyle(MarketTheme.muted)
                }
                Section("Connection details") {
                    Text(store.snapshot.status).font(.caption).foregroundStyle(MarketTheme.muted)
                    if let error = store.snapshot.error { Text(error).font(.caption).foregroundStyle(.red) }
                    if let profile = store.snapshot.profile {
                        Text(profile.graphLabel).font(.caption)
                        Text(profile.coverage).font(.caption).foregroundStyle(MarketTheme.muted)
                        if let error = profile.error { Text(error).font(.caption).foregroundStyle(.red) }
                    }
                }
                Section { TextField("One server URL per line", text: $servers, prompt: Text("One server URL per line").foregroundColor(MarketTheme.muted), axis: .vertical).lineLimit(4...8).marketFont(size: 13).marketNoAutocapitalization().autocorrectionDisabled() } header: { Text("Message servers") } footer: { Text("These servers help your app discover and share public listings over the internet. Nearby device exchange is planned for a later version.") }
                Section {
                    MarketInlineError()
                    Button("Save connections") {
                        settings.relays = servers.components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                        do { store.command(["type": "set_settings", "settings": try MarketJSON.object(settings)]) { if $0 { dismiss() } } } catch { store.alert = error.localizedDescription }
                    }
                }
            }.scrollContentBackground(.hidden).background(MarketTheme.paper).navigationTitle("Connections").marketInlineTitle()
                .toolbar { ToolbarItem(placement: .confirmationAction) { MarketDoneButton { dismiss() } } }
                .onAppear { servers = settings.relays.joined(separator: "\n") }
        }
    }
}

struct DisplayCurrencyPicker: View {
    @ObservedObject var store: MarketStore
    var body: some View {
        Picker("Display currency", selection: Binding(get: { store.snapshot.settings.currency }, set: { value in
            var settings = store.snapshot.settings
            settings.currency = value
            store.saveSettings(settings, key: "", replaceKey: false)
        })) {
            ForEach(nativeCurrencyOptions, id: \.self) { Text($0).tag($0) }
        }
    }
}
