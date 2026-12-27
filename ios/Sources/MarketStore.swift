import Foundation
import CryptoKit
import SwiftUI
#if os(iOS)
import UIKit
import UserNotifications
#elseif os(macOS)
import AppKit
#endif

@MainActor
final class MarketStore: ObservableObject {
    @Published private(set) var snapshot: MarketSnapshot = .empty
    private(set) var unreadThreads = 0
    private(set) var waitingForMe = 0
    private(set) var hasBackupKey = false
    /// The profile was made from twelve words, and they are on this device.
    private(set) var hasRecoveryWords = false
    private(set) var wordsMadeHere = false
    private(set) var escrowCards: [EscrowCard] = []
    private(set) var unorderedTrades: [EscrowCard] = []
    private(set) var escrowJobs: [EscrowCard] = []
    private var cachedUnattendedTrades: [String] = []
    var unattendedTrades: [String] { ready ? cachedUnattendedTrades : [] }
    private(set) var escrowRevision: UInt64 = 0
    @Published private(set) var ready = false
    @Published private(set) var busy = false
    var messageDrafts = NativeMessageDrafts()
    /// What somebody wrote about a protected order and has not sent, while the app runs.
    var tradeWords = NativeMessageDrafts()
    /// Opened photos of private messages, for this account only.
    let privatePhotos: NSCache<NSString, PrivatePhoto> = {
        let cache = NSCache<NSString, PrivatePhoto>()
        #if os(iOS)
        cache.totalCostLimit = 40 * 1024 * 1024
        #else
        cache.totalCostLimit = 80 * 1024 * 1024
        #endif
        return cache
    }()
    #if os(iOS)
    private var memoryWarningObserver: NSObjectProtocol?
    #endif
    @Published var alert: String?
    @Published private(set) var refreshProblem: String?
    @Published private(set) var activeSheetCount = 0
    /// The page for a name or key is open. It shows problems itself: an alert under it would close it.
    @Published var signingIn = false
    @Published private(set) var activeSheetID: UUID?
    @Published private(set) var profileSetupRequested = false
    private var profileSheets = NativeProfileSheetStack()
    @Published var activeOrderID: String?
    /// Words to search for next, asked for by a page that then closes.
    @Published var lookFor: String?
    /// A listing to open next, once the pages above it have closed.
    @Published var openNext: MarketListing?
    /// The finished trip that somebody books once more.
    private(set) var bookedAgain: String?
    /// Pages showing a protected payment. The background leaves trades alone while one is open.
    @Published var escrowPages = 0
    @Published private(set) var deviceLinkURL: String?
    private var deviceLink: MarketDeviceLink?
    private var linkingSecret: String?
    private var linkPolling = false
    private var pairing: MarketSignerPairing?
    @Published var signerApprovalURL: URL?
    private func signerObserver() -> MarketSignerObserver {
        let generation = accountGeneration
        return MarketSignerObserver { [weak self] url in
            guard let self, self.accountGeneration == generation else { return }
            self.signerApprovalURL = URL(string: url)
        }
    }
    func cancelSignerPairing() {
        guard let pairing else { return }
        pairing.cancel()
        self.pairing = nil
        signerApprovalURL = nil
        setBusy(false)
    }
    private var accountGeneration = 0
    private let aiIntentGate = NativeAIIntentGate()
    private let aiPreferenceQueue = DispatchQueue(label: "to.iris.market.ai-preference", qos: .userInitiated)
    private var operationCount = 0
    var aiIntentEpoch: Int { aiIntentGate.current }
    private let queue = DispatchQueue(label: "to.iris.market.core", qos: .userInitiated)
    private let inferenceQueue = DispatchQueue(label: "to.iris.market.inference", qos: .userInitiated)
    private let pairingQueue = DispatchQueue(label: "to.iris.market.pairing", qos: .userInitiated)
    private let deviceLinkQueue = DispatchQueue(label: "to.iris.market.device-link", qos: .utility)
    private let enrollmentQueue = DispatchQueue(label: "to.iris.market.enrollment", qos: .utility)
    private var app: MarketApp?
    #if DEBUG
    private var messageFixture = NativeMessageFixture()
    #endif
    private var timer: Timer?
    private var resting = false
    private var leftAt: Date?
    private var aiAvailabilityChecked = Date.distantPast
    private var snapshotRefreshInFlight = false
    // Updated on MainActor to skip FFI copies, decoding, and SwiftUI re-renders when 2s polls are unchanged.
    private var lastSnapshotDigest: SHA256.Digest?
    private var lastSnapshotRevision: UInt64?
    @Published private(set) var pushEnabled = false
    @Published var pushRoute: NativePushRoute?
    var activePushPeerID: String?
    var activePushThreadID: String?
    private var pushPublicDirectory: URL?
    private var pushIntent = 0
    private var pushSyncSequence: UInt64 = 0
    private var pushDeviceSecret: String?
    private struct PushSyncFingerprint: Equatable {
        let owner: String
        let enabled: Bool
        let messagingReady: Bool
        let profileNameRequired: Bool
        let token: String?
        let invite: String?
        let conversationCount: Int
        let conversationSummaryHash: Int
        let orderCount: Int
    }
    private var lastPushFingerprint: PushSyncFingerprint?
    private var pushSyncTask: Task<Void, Never>?
    #if os(iOS)
    private let pushRuntime = NativePushRuntime()
    #endif
    private var localAITask: Task<Void, Never>?
    private var remoteReviewRequest: UUID?
    private var localAIRequest = UUID()
    private var listingOffers = NativeListingOffers()
    private var searchContinuation = NativeSearchContinuation()
    private var browseVisibility = NativeBrowseVisibility()
    private var browseVisible: Bool { browseVisibility.isVisible }
    private var homeStartedContext: String?
    var homeFilterActive: Bool { snapshot.showAllResults != true && aiSearchEnabled && snapshot.settings.ai.curateFeed && snapshot.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    var curationActive: Bool { homeFilterActive || snapshot.settings.ai.enabled && snapshot.aiSearch && !snapshot.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    func setBrowseVisible(_ visible: Bool, owner: UUID) {
        guard browseVisibility.update(visible, owner: owner) else { return }
        if visible { homeStartedContext = nil; continueLocalSearch() }
        else if homeFilterActive && (localAITask != nil || snapshot.localCuration != nil || busy) { cancelLocalAI() }
    }
    func saveHomeFilter(enabled: Bool, prompt: String) {
        var settings = snapshot.settings
        let prompt = String(prompt.trimmingCharacters(in: .whitespacesAndNewlines).prefix(1000))
        guard settings.ai.curateFeed != enabled || settings.ai.interests != prompt else { return }
        settings.ai.curateFeed = enabled
        settings.ai.interests = prompt
        _ = saveSettings(settings, key: "", replaceKey: false, expectedAIIntent: aiIntentEpoch) { [weak self] success in
            if success { self?.continueLocalSearch() }
        }
    }
    @Published private(set) var localAIProgress: String?
    @Published private(set) var localAIStatus: String?
    @Published private(set) var searchPaused = false
    /// Read together with the snapshot, which is set right after it.
    private(set) var loadingListings = true
    @Published private(set) var aiTestBusy = false
    @Published private(set) var aiTestResult: NativeAITestResult?
    @Published private(set) var aiTestError: String?
    private let aiTestSession = NativeAITestSession()
    private var aiTestTask: Task<Void, Never>?
    var aiPreferencesEditing = false
    private var initializingLocalAI = false
    private var localAIDefault = NativeLocalAIDefault()
    private let appleAvailability: @Sendable () -> String?
    @Published private(set) var appleAIUnavailableReason: String?
    let demo: Bool

    init(demo: Bool, appleAvailability: @escaping @Sendable () -> String? = { OnDeviceAI.unavailableReason }) {
        self.demo = demo; self.appleAvailability = appleAvailability
        #if os(iOS)
        memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.privatePhotos.removeAllObjects()
                ListingDraftCache.clear()
            }
        }
        #endif
        refreshAIAvailability()
        open()
    }
    deinit {
        #if os(iOS)
        if let memoryWarningObserver { NotificationCenter.default.removeObserver(memoryWarningObserver) }
        #endif
    }
    private func setBusy(_ value: Bool) {
        if busy != value { busy = value }
    }
    private func setAlert(_ value: String?) {
        if alert != value { alert = value }
    }
    private func setProfileSetupRequested(_ value: Bool) {
        if profileSetupRequested != value { profileSetupRequested = value }
    }
    private func applySnapshot(_ next: MarketSnapshot) {
        let cards = next.escrowCards
        let orderedTradeIDs = Set(next.orders.compactMap(\.escrowTradeId))
        let unordered = cards.filter { !orderedTradeIDs.contains($0.id) }
        let providerCards = cards.filter { $0.deal.provider == next.publicKey }
        let jobs = providerCards.filter(\.needsProvider) + providerCards.filter { !$0.needsProvider }
        let seenTurns = SeenTurns.idSet
        let tradesWaitingCount = unordered.reduce(0) { count, card in
            let waits = card.unanswered || (card.needs != nil && !(card.needs == "deliver" && seenTurns.contains(card.id)))
            return count + ((card.deal.provider != next.publicKey && waits) ? 1 : 0)
        }
        var revHasher = Hasher()
        revHasher.combine(next.tradeSteps?.count ?? 0)
        for order in next.orders where order.escrowTradeId != nil {
            revHasher.combine(order.id)
            revHasher.combine(order.status)
        }
        let nextEscrowRevision = UInt64(bitPattern: Int64(revHasher.finalize()))
        let nextUnattended: [String]
        if !demo && next.messagingReady {
            let now = Date().timeIntervalSince1970
            var ordersByID: [String: MarketOrder] = [:]
            ordersByID.reserveCapacity(next.orders.count)
            for order in next.orders { ordersByID[order.id] = order }
            nextUnattended = cards.compactMap { card in
                guard card.joined else { return nil }
                switch card.status {
                case "Declined":
                    guard let orderID = card.deal.orderId, let order = ordersByID[orderID],
                          order.buyer == next.publicKey, now - Double(order.updatedAt) < 2 * 86_400 else { return nil }
                    return card.id
                case "Payment refunded":
                    guard let orderID = card.deal.orderId, let order = ordersByID[orderID], !order.terminal else { return nil }
                    return card.id
                case "Payment released":
                    return nil
                default:
                    return card.id
                }
            }
        } else {
            nextUnattended = []
        }

        escrowCards = cards
        unorderedTrades = unordered
        escrowJobs = jobs
        escrowRevision = nextEscrowRevision
        cachedUnattendedTrades = nextUnattended
        unreadThreads = next.unreadThreads + tradesWaitingCount
        waitingForMe = next.orders.filter(\.waitsForMe).count + jobs.filter(\.needsProvider).count
        lastSnapshotRevision = next.revision
        loadingListings = NativePhotoFilter.underway(before: loadingListings, status: next.status)
        snapshot = next
    }
    /// Whoever opens a trade has seen that the money is locked.
    func sawTrade(_ id: String) {
        guard unorderedTrades.contains(where: { $0.id == id && $0.needs == "deliver" }), !SeenTurns.contains(id) else { return }
        SeenTurns.add(id)
        let seenTurns = SeenTurns.idSet
        let tradesWaitingCount = unorderedTrades.reduce(0) { count, card in
            let waits = card.unanswered || (card.needs != nil && !(card.needs == "deliver" && seenTurns.contains(card.id)))
            return count + ((card.deal.provider != snapshot.publicKey && waits) ? 1 : 0)
        }
        objectWillChange.send()
        unreadThreads = snapshot.unreadThreads + tradesWaitingCount
    }
    var aiSearchEnabled: Bool {
        let ai = snapshot.settings.ai
        return NativeAIReadiness.isOn(enabled: ai.enabled, provider: ai.provider, model: ai.model, endpoint: ai.baseUrl, localAvailable: appleAIUnavailableReason == nil, preview: demo)
    }
    private func acceptSnapshot(_ next: MarketSnapshot, digest: SHA256.Digest? = nil) {
        #if DEBUG
        let next = messageFixture.project(next)
        #endif
        if next.revision >= snapshot.revision {
            if next.settings.ai != snapshot.settings.ai { invalidateAITest() }
            if snapshot.approvingChatDevice == true, next.approvingChatDevice != true, let issue = next.error {
                setAlert(issue)
            }
            lastSnapshotDigest = digest
            applySnapshot(next)
            syncPush()
            if next.profileNameRequired != true || demo {
                setProfileSetupRequested(false)
                if let held = heldForName {
                    heldForName = nil
                    if held.owner == next.publicKey { held.run() } else { held.cancel() }
                }
            }
        }
    }
    func requestProfileSetup() {
        if ready && !demo && snapshot.profileNameRequired == true { setProfileSetupRequested(true) }
    }
    func dismissProfileSetup() {
        setProfileSetupRequested(false)
        let held = heldForName; heldForName = nil
        held?.cancel()
    }
    /// What someone was doing when they were asked for a name. It continues once they gave one.
    private struct HeldForName { let owner: String; let run: () -> Void; let cancel: () -> Void }
    private var heldForName: HeldForName?
    private func holdForName(cancel: @escaping () -> Void = {}, run: @escaping () -> Void) {
        let earlier = heldForName
        heldForName = HeldForName(owner: snapshot.publicKey, run: run, cancel: cancel)
        earlier?.cancel(); requestProfileSetup()
    }
    func whenNamed(_ action: @escaping () -> Void) {
        if ready && !demo && snapshot.profileNameRequired == true { holdForName(run: action) } else { action() }
    }
    func registerSheet(_ id: UUID) {
        profileSheets.register(id); activeSheetCount = profileSheets.ids.count; activeSheetID = profileSheets.top
    }
    func unregisterSheet(_ id: UUID) {
        profileSheets.unregister(id); activeSheetCount = profileSheets.ids.count; activeSheetID = profileSheets.top
    }
    func refreshAIAvailability() {
        aiAvailabilityChecked = Date()
        let check = appleAvailability
        let generation = accountGeneration
        Task.detached(priority: .utility) { [weak self] in
            let reason = check()
            await MainActor.run {
                guard let self, self.accountGeneration == generation else { return }
                if self.appleAIUnavailableReason != reason {
                    self.appleAIUnavailableReason = reason
                }
                self.offerLocalAIDefault()
            }
        }
    }
    private struct StartupHeader: Decodable {
        struct SettingsHeader: Decodable {
            var currencyInitialized: Bool?
        }
        let publicKey: String
        let settings: SettingsHeader?
        let supportedCurrencies: [String]?
    }
    private func open() {
        let demo = self.demo
        #if os(iOS)
        if pushEnabled, !snapshot.publicKey.isEmpty {
            let previousOwner = snapshot.publicKey
            pushSyncSequence += 1; let sequence = pushSyncSequence
            Task { await pushRuntime.sync(owner:previousOwner,filtersJSON:"{}",enabled:false,token:nil,sequence:sequence) }
        }
        #endif
        pushSyncTask?.cancel(); pushSyncTask = nil; lastPushFingerprint = nil
        localAIRequest = UUID(); localAITask?.cancel(); localAITask = nil; localAIProgress = nil; localAIStatus = nil
        listingOffers = NativeListingOffers()
        let previous = app
        pushRoute = nil; activePushPeerID = nil; activePushThreadID = nil
        invalidateAITest()
        app = nil; ready = false; hasBackupKey = false; hasRecoveryWords = false; wordsMadeHere = false; activeOrderID = nil; lastSnapshotDigest = nil; lastSnapshotRevision = nil
        escrowCards = []; unorderedTrades = []; escrowJobs = []; cachedUnattendedTrades = []; escrowRevision = 0
        dismissProfileSetup(); stopPolling(); accountGeneration += 1; operationCount = 0; setBusy(false); privatePhotos.removeAllObjects()
        if previous != nil { ListingDraftCache.clear() }
        Task { await EscrowWalletRegistry.shared.closeAll() }
        _ = aiIntentGate.advance()
        let generation = accountGeneration
        let observer = signerObserver()
        signerApprovalURL = nil
        queue.async { [weak self] in
            do {
                #if os(iOS)
                if !demo && !NativeTestStorage.enabled { NativePushCredentials.remove() }
                #endif
                previous?.shutdown()
                let credential = "identity"
                let secret: String
                if demo { secret = generateSecretKey() }
                else if let existing = try SecureStore.read(credential) { secret = existing }
                else {
                    secret = try RecoveryWords.newProfile()
                    if !demo { try SecureStore.write(try publicKeyForSecret(secret: secret), account: "identity.bootstrap") }
                    try SecureStore.write(secret, account: credential)
                }
                let base = try NativeTestStorage.applicationSupportDirectory()
                var baseFolder = base.appendingPathComponent(demo ? "IrisMarketPreview" : "IrisMarket", isDirectory: true)
                try FileManager.default.createDirectory(at: baseFolder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                var backupExclusion = URLResourceValues(); backupExclusion.isExcludedFromBackup = true
                try? baseFolder.setResourceValues(backupExclusion)
                let app: MarketApp
                var publicDirectory = baseFolder
                var notificationDeviceSecret = secret
                let ownKeyOnly = demo || (NativeTestStorage.enabled && NativeTestStorage.localRelay == nil)
                let account = ownKeyOnly ? nil : try SecureStore.read("active.account")
                var knownOwner: String?
                var hasBackup = false
                if NativeTestStorage.enabled && account == nil {
                    #if DEBUG
                    if !demo, let relay = ProcessInfo.processInfo.environment["MARKET_ESCROW_TEST_RELAY"] {
                        app = try MarketApp.localTestProfile(dataDir: baseFolder.path, secretKey: secret, relay: relay)
                    } else {
                        app = try MarketApp(dataDir: baseFolder.path, secretKey: secret, demo: true)
                    }
                    #else
                    app = try MarketApp(dataDir: baseFolder.path, secretKey: secret, demo: true)
                    #endif
                    hasBackup = !demo
                } else if let owner = account {
                    guard let bundle = try NativeAccountBundle.load(owner) else { throw SecureStore.StorageError.status(-25300) }
                    knownOwner = bundle.ownerPublicKey
                    hasBackup = !demo && bundle.ownerSecret != nil
                    var folder = NativeAccountFolder.url(base: baseFolder, owner: bundle.ownerPublicKey, legacy: bundle.legacy)
                    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                    try? folder.setResourceValues(backupExclusion)
                    publicDirectory = folder; notificationDeviceSecret = bundle.deviceSecret
                    if let shared = NativePushStorage.directory(owner:bundle.ownerPublicKey), FileManager.default.fileExists(atPath:shared.appendingPathComponent("private-messages/messages.sqlite3").path) {
                        guard !FileManager.default.fileExists(atPath:folder.appendingPathComponent("private-messages/messages.sqlite3").path) else { throw CocoaError(.fileWriteFileExists) }
                        app = try MarketApp.withSharedPrivateStore(dataDir:folder.path,privateDataDir:shared.path,ownerPublicKey:bundle.ownerPublicKey,ownerSecret:bundle.ownerSecret,deviceSecret:bundle.deviceSecret,authorization:bundle.authorization)
                    } else { app = try MarketApp.withIdentity(dataDir: folder.path, ownerPublicKey: bundle.ownerPublicKey, ownerSecret: bundle.ownerSecret, deviceSecret: bundle.deviceSecret, authorization: bundle.authorization) }
                    if let credential = bundle.remoteSigner {
                        try app.attachRemoteSigner(credential: credential, observer: observer)
                    }
                } else {
                    try FileManager.default.createDirectory(at: baseFolder, withIntermediateDirectories: true)
                    let owner = try publicKeyForSecret(secret:secret)
                    knownOwner = owner
                    hasBackup = !demo
                    if !demo, let shared = NativePushStorage.directory(owner:owner), FileManager.default.fileExists(atPath:shared.appendingPathComponent("private-messages/messages.sqlite3").path) {
                        guard !FileManager.default.fileExists(atPath:baseFolder.appendingPathComponent("private-messages/messages.sqlite3").path) else { throw CocoaError(.fileWriteFileExists) }
                        app = try MarketApp.withSharedPrivateStore(dataDir:baseFolder.path,privateDataDir:shared.path,ownerPublicKey:owner,ownerSecret:secret,deviceSecret:secret,authorization:nil)
                    } else if !demo, try SecureStore.read("identity.bootstrap") == owner {
                        app = try MarketApp.freshProfile(dataDir: baseFolder.path, secretKey: secret)
                        try SecureStore.remove("identity.bootstrap")
                    } else { app = try MarketApp(dataDir: baseFolder.path, secretKey: secret, demo: demo) }
                }
                if !demo && !NativeTestStorage.enabled && NativePushStorage.configured, let owner = knownOwner {
                    for payload in NativePushPendingFile.drain(owner: owner) { try? app.ingestPushPayload(payload: payload) }
                }
                // Without them only the copy online stays away.
                if !demo, let words = try? RecoveryWords.read(knownOwner ?? publicKeyForSecret(secret: secret)) { try? app.useRecoveryWords(words: words) }
                let decoder = MarketJSON.decoder()
                var initial = try app.command(request: #"{"type":"set_filter","query":"","side":"offer","ai_search":false}"#)
                let header = try decoder.decode(StartupHeader.self, from: Data(initial.utf8))
                if header.settings?.currencyInitialized != true {
                    let supported = header.supportedCurrencies ?? nativeCurrencyOptions
                    let regional = Locale.current.currency?.identifier.uppercased() ?? "USD"
                    let currency = supported.contains(regional) ? regional : "USD"
                    let request = String(decoding: try JSONSerialization.data(withJSONObject: ["type": "initialize_currency", "currency": currency]), as: UTF8.self)
                    initial = try app.command(request: request)
                }
                let pushDesired = !demo && !NativeTestStorage.enabled && NativePushStorage.configured && UserDefaults.standard.bool(forKey: "market.notifications.\(header.publicKey)")
                if !demo && !NativeTestStorage.enabled && NativePushStorage.configured {
                    initial = try app.command(request: "{\"type\":\"set_push_enabled\",\"enabled\":\(pushDesired)}")
                }
                let initialData = Data(initial.utf8)
                let finalSnapshot = try decoder.decode(MarketSnapshot.self, from: initialData)
                let finalDigest = SHA256.hash(data: initialData)
                let finalHasBackup = hasBackup
                let finalHasWords = try !demo && RecoveryWords.read(finalSnapshot.publicKey) != nil
                let finalWordsMadeHere = try finalHasWords && WalletCredentials.device(of: finalSnapshot.publicKey) == finalSnapshot.publicKey
                let finalPushEnabled = !demo && !NativeTestStorage.enabled && NativePushStorage.configured && UserDefaults.standard.bool(forKey: "market.notifications.\(finalSnapshot.publicKey)")
                #if os(iOS)
                if finalPushEnabled, let shared = NativePushStorage.directory(owner: finalSnapshot.publicKey) {
                    try? NativePushCredentials(owner: finalSnapshot.publicKey, deviceSecret: notificationDeviceSecret, directory: shared.path).save()
                }
                #endif
                Task { @MainActor in
                    guard let self, self.accountGeneration == generation else { app.shutdown(); return }
                    self.app = app
                    self.lastSnapshotDigest = finalDigest
                    self.hasBackupKey = finalHasBackup
                    self.hasRecoveryWords = finalHasWords; self.wordsMadeHere = finalWordsMadeHere
                    #if DEBUG
                    self.applySnapshot(self.messageFixture.project(finalSnapshot))
                    #else
                    self.applySnapshot(finalSnapshot)
                    #endif
                    self.ready = true
                    self.pushPublicDirectory = publicDirectory; self.pushDeviceSecret = notificationDeviceSecret
                    if self.pushEnabled != finalPushEnabled { self.pushEnabled = finalPushEnabled }
                    #if os(iOS)
                    if !demo && !NativeTestStorage.enabled { MarketPushDelegate.store = self }
                    if self.pushEnabled {
                        UIApplication.shared.registerForRemoteNotifications()
                    }
                    #endif
                    self.startPolling(refreshImmediately: false)
                    #if os(iOS)
                    if let pending = MarketPushDelegate.pendingTap { MarketPushDelegate.pendingTap = nil; Task { await self.receivePush(pending,tapped:true) } }
                    #endif
                }
            } catch { Task { @MainActor in self?.setAlert(marketErrorMessage(error)) } }
        }
    }
    func startPolling(refreshImmediately: Bool = true) {
        guard ready else { return }
        #if os(macOS)
        guard NSApplication.shared.isActive else { rest(); return }
        #endif
        guard timer == nil || resting else { return }
        resting = false
        // After a longer break Home starts with what is new, not with what was there before.
        let away = leftAt.map { Date().timeIntervalSince($0) } ?? 0
        leftAt = nil
        if away > 30 * 60 && snapshot.query.isEmpty { command(["type": "refresh"]) }
        refreshAIAvailability(); syncPush()
        if refreshImmediately { refreshSnapshot() } else { continueForegroundWork() }
        schedulePolling(every: 2)
    }
    func stopPolling() {
        timer?.invalidate(); timer = nil; resting = false
        leftAt = leftAt ?? Date()
        stopForegroundWork()
    }
    /// Behind other windows, or while someone shares the way behind another app, orders and messages update slowly and without AI work.
    func rest() {
        guard ready, !resting else { return }
        resting = true
        leftAt = leftAt ?? Date()
        stopForegroundWork()
        schedulePolling(every: 10)
    }
    private func schedulePolling(every seconds: TimeInterval) {
        timer?.invalidate()
        let next = Timer.scheduledTimer(withTimeInterval: seconds, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refreshSnapshot() }
        }
        next.tolerance = seconds / 5
        timer = next
    }
    private func stopForegroundWork() {
        if localAITask != nil || snapshot.localCuration != nil || remoteReviewRequest != nil {
            cancelLocalAI()
            if homeFilterActive { homeStartedContext = nil }
        }
        activePushPeerID = nil; activePushThreadID = nil
    }
    private func continueForegroundWork() {
        guard !resting else { return }
        // The system's model can become ready without anything else changing.
        if Date().timeIntervalSince(aiAvailabilityChecked) > 30 { refreshAIAvailability() }
        continueLocalSearch()
    }
    func refreshInbox() { refreshSnapshot(onOpen: true) }
    private func refreshSnapshot(onOpen: Bool = false) {
        guard let app, !snapshotRefreshInFlight else { return }
        snapshotRefreshInFlight = true
        let generation = accountGeneration
        let hadProblem = refreshProblem != nil
        let forceFull = hadProblem || lastSnapshotRevision == nil
        let sinceRevision = forceFull ? nil : lastSnapshotRevision
        let previousDigest = forceFull ? nil : lastSnapshotDigest
        queue.async { [weak self] in
            do {
                let rawOptional: String?
                if let sinceRevision {
                    rawOptional = try app.snapshotIfChanged(sinceRevision: sinceRevision)
                } else {
                    rawOptional = try app.snapshot()
                }
                guard let raw = rawOptional else {
                    Task { @MainActor in
                        self?.snapshotRefreshInFlight = false
                        if let self, self.accountGeneration == generation, self.timer != nil {
                            self.continueForegroundWork()
                        }
                    }
                    return
                }
                let data = Data(raw.utf8)
                let digest = SHA256.hash(data: data)
                guard previousDigest == nil || digest != previousDigest else {
                    Task { @MainActor in
                        self?.snapshotRefreshInFlight = false
                        if let self, self.accountGeneration == generation, self.timer != nil {
                            self.continueForegroundWork()
                        }
                    }
                    return
                }
                let next = try MarketJSON.decoder().decode(MarketSnapshot.self, from: data)
                Task { @MainActor in
                    self?.snapshotRefreshInFlight = false
                    if let self, self.accountGeneration == generation, (onOpen || self.timer != nil) {
                        if self.refreshProblem != nil { self.refreshProblem = nil }
                        self.acceptSnapshot(next, digest: digest); self.continueForegroundWork()
                    }
                }
            } catch { Task { @MainActor in
                guard let self else { return }
                self.snapshotRefreshInFlight = false
                let problem = marketErrorMessage(error)
                if self.accountGeneration == generation, self.timer != nil, self.refreshProblem != problem { self.refreshProblem = problem }
            } }
        }
    }
    func privateMatchCandidates(entry: String, completion: @escaping ([PrivateMatchCandidate]) -> Void) {
        guard let app else { completion([]); return }
        let generation = accountGeneration
        queue.async { [weak self] in
            let result = Result {
                let json = try app.privateMatchCandidates(entry: entry)
                return try MarketJSON.decoder().decode([PrivateMatchCandidate].self, from: Data(json.utf8))
            }
            DispatchQueue.main.async {
                guard let self, self.accountGeneration == generation else { return }
                switch result {
                case .success(let candidates): completion(candidates)
                case .failure(let error): self.alert = error.localizedDescription; completion([])
                }
            }
        }
    }
    private struct HandoffReply: Decodable { let handoffPass: String? }
    private struct PublishReply: Decodable { let published: MarketListing? }
    /// Loads a public profile for a page. The Mac sidebar can build a page twice, so the profile closes with its last page.
    func showProfile(_ author: String, on page: UUID) {
        profilePages[page] = author
        command(["type": "load_profile", "author": author])
    }
    func leaveProfile(on page: UUID) {
        guard let author = profilePages.removeValue(forKey: page), !profilePages.values.contains(author) else { return }
        command(["type": "close_profile", "author": author])
    }
    private var profilePages: [UUID: String] = [:]
    var orderUpdatesRead: Set<String> = []
    func command(_ value: [String: Any], expectedAIIntent: Int? = nil, urgentPreference: Bool = false, publishExpiry: NativeListingExpiry? = nil, completion: ((Bool) -> Void)? = nil) {
        runCommand(value, expectedAIIntent: expectedAIIntent, urgentPreference: urgentPreference, publishExpiry: publishExpiry, completion: completion)
    }
    /// Posts a listing and hands back the live one.
    func publish(_ draft: [String: Any], expiry: NativeListingExpiry, completion: @escaping (Bool, MarketListing?) -> Void) {
        var live: MarketListing?
        runCommand(["type": "publish", "draft": draft], publishExpiry: expiry, onPublished: { live = $0 }) { completion($0, live) }
    }
    func showOrderHandoff(_ request: [String: Any], onPass: @escaping (String) -> Void, completion: @escaping (Bool) -> Void) {
        runCommand(request, onHandoffPass: onPass, completion: completion)
    }
    private static let backgroundReviewCommands: Set<String> = [
        "begin_local_curation", "apply_search_plan", "apply_local_curation", "cancel_local_curation",
        "curate", "record_listing_view", "load_variations", "close_variations",
        "found_money", "collecting_money", "check_money", "check_sent",
        "payment_started", "payment_stopped", "mark_messages_read", "mark_notifications_presented",
        "set_map_area", "close_profile", "load_context"
    ]
    private static let quietBusyCommands: Set<String> = [
        "save", "send_trade_step", "record_listing_view", "load_variations", "close_variations",
        "found_money", "collecting_money", "check_money", "check_sent",
        "payment_started", "payment_stopped", "mark_messages_read", "mark_notifications_presented",
        "set_map_area", "begin_local_curation", "apply_search_plan", "apply_local_curation",
        "cancel_local_curation", "load_profile", "close_profile", "load_context", "open_collection"
    ]
    private func runCommand(_ value: [String: Any], expectedAIIntent: Int? = nil, urgentPreference: Bool = false, publishExpiry: NativeListingExpiry? = nil, aiKeyUpdate: (account: String, key: String)? = nil, aiKeyAccount: String? = nil, onHandoffPass: ((String) -> Void)? = nil, onPublished: ((MarketListing) -> Void)? = nil, completion: ((Bool) -> Void)?) {
        #if DEBUG
        if NativeMessageFixture.enabled && messageFixture.apply(value) {
            applySnapshot(messageFixture.project(snapshot)); completion?(true); return
        }
        #endif
        guard let app else { completion?(false); return }
        if NativeProfileSetupGate.requiresSetup(command: value["type"] as? String ?? "", nameRequired: snapshot.profileNameRequired == true, demo: demo) {
            holdForName(cancel: { completion?(false) }) { [weak self] in
                self?.runCommand(value, expectedAIIntent: expectedAIIntent, urgentPreference: urgentPreference, publishExpiry: publishExpiry, aiKeyUpdate: aiKeyUpdate, aiKeyAccount: aiKeyAccount, onHandoffPass: onHandoffPass, onPublished: onPublished, completion: completion)
            }
            return
        }
        let cmdType = value["type"] as? String ?? ""
        let backgroundReview = Self.backgroundReviewCommands.contains(cmdType)
        do {
            let request = String(decoding: try JSONSerialization.data(withJSONObject: value), as: UTF8.self)
            if !backgroundReview { setAlert(nil) }
            let showsBusy = !Self.quietBusyCommands.contains(cmdType) && (value["patch"] as? [String: Any])?["location"] == nil
            if showsBusy { operationCount += 1; setBusy(true) }
            let generation = accountGeneration
            let gate = aiIntentGate
            let epoch = cmdType == "set_settings" ? (expectedAIIntent ?? gate.current) : nil
            let inferenceEpoch = ["curate", "check_ai"].contains(cmdType) ? gate.current : nil
            let commandQueue = urgentPreference ? aiPreferenceQueue : (["curate", "check_ai"].contains(cmdType) ? inferenceQueue : queue)
            commandQueue.async { [weak self] in
                do {
                    var request: String = try {
                        guard let publishExpiry, var publish = try JSONSerialization.jsonObject(with: Data(request.utf8)) as? [String: Any], publish["type"] as? String == "publish", var draft = publish["draft"] as? [String: Any] else { return request }
                        draft["expires_at"] = publishExpiry.deadline(publishedAt: Int64(Date().timeIntervalSince1970)).map { $0 as Any } ?? NSNull()
                        publish["draft"] = draft
                        return String(decoding: try JSONSerialization.data(withJSONObject: publish), as: UTF8.self)
                    }()
                    if let aiKeyAccount {
                        let key = try SecureStore.read(aiKeyAccount) ?? ""
                        if var payload = try JSONSerialization.jsonObject(with: Data(request.utf8)) as? [String: Any] {
                            payload["api_key"] = key
                            request = String(decoding: try JSONSerialization.data(withJSONObject: payload), as: UTF8.self)
                        }
                    }
                    let response: String
                    if let epoch {
                        guard let result = try gate.perform(at: epoch, { () throws -> String in
                            if let aiKeyUpdate {
                                if aiKeyUpdate.key.isEmpty { try SecureStore.remove(aiKeyUpdate.account) }
                                else { try SecureStore.write(aiKeyUpdate.key, account: aiKeyUpdate.account) }
                            }
                            if var merged = try JSONSerialization.jsonObject(with: Data(request.utf8)) as? [String: Any], var preferences = merged["settings"] as? [String: Any] {
                                let fresh = try MarketJSON.decoder().decode(MarketSnapshot.self, from: Data(try app.snapshot().utf8))
                                if expectedAIIntent == nil {
                                    preferences["ai"] = try MarketJSON.object(fresh.settings.ai)
                                } else {
                                    var latest = try MarketJSON.object(fresh.settings) as! [String: Any]
                                    latest["ai"] = preferences["ai"]; preferences = latest
                                }
                                merged["settings"] = preferences
                                return try app.command(request: String(decoding: try JSONSerialization.data(withJSONObject: merged), as: UTF8.self))
                            }
                            return try app.command(request: request)
                        }) else {
                            Task { @MainActor in
                                guard let self, self.accountGeneration == generation else { completion?(false); return }
                                if showsBusy { self.operationCount -= 1; self.setBusy(self.operationCount > 0) }; completion?(false)
                            }; return
                        }
                        response = result
                    } else { response = try app.command(request: request) }
                    let data = Data(response.utf8)
                    let digest = onHandoffPass == nil ? SHA256.hash(data: data) : nil
                    let next = try MarketJSON.decoder().decode(MarketSnapshot.self, from: data)
                    // A handoff pass belongs only to the open code screen, never the observable snapshot.
                    let pass = try onHandoffPass == nil ? nil : MarketJSON.decoder().decode(HandoffReply.self, from: data).handoffPass
                    let published = try onPublished == nil ? nil : MarketJSON.decoder().decode(PublishReply.self, from: data).published
                    Task { @MainActor in
                        guard let self, self.accountGeneration == generation else { completion?(false); return }
                        self.acceptSnapshot(next, digest: digest)
                        if let published { onPublished?(published) }
                        if showsBusy { self.operationCount -= 1; self.setBusy(self.operationCount > 0) }
                        if let error = next.error, !error.isEmpty { if !backgroundReview { self.setAlert(error) }; completion?(false) }
                        else if let onHandoffPass {
                            let validate = (value["type"] as? String == "show_pickup_receipt") ? MarketOrderHandoff.receiptInput : MarketOrderHandoff.passInput
                            guard let pass, let valid = validate(pass) else {
                                self.setAlert("Could not prepare the code."); completion?(false); return
                            }
                            onHandoffPass(valid); completion?(true)
                        } else { completion?(true) }
                    }
                } catch { Task { @MainActor in
                    guard let self, self.accountGeneration == generation else { completion?(false); return }
                    if showsBusy { self.operationCount -= 1; self.setBusy(self.operationCount > 0) }
                    if !backgroundReview && (inferenceEpoch == nil || inferenceEpoch == self.aiIntentEpoch) { self.setAlert(marketErrorMessage(error)); self.refreshSnapshot() }
                    completion?(false)
                } }
            }
        } catch { if !backgroundReview { setAlert(marketErrorMessage(error)) }; completion?(false) }
    }
    func filter(query: String, side: String, aiSearch: Bool = false, showAllResults: Bool? = nil, networkOnly: Bool? = nil, remembered: Bool = false, completion: ((Bool) -> Void)? = nil) {
        searchContinuation.stop()
        if localAIProgress != nil && (query != snapshot.query || side != snapshot.side || aiSearch != snapshot.aiSearch || showAllResults != nil || networkOnly != nil) {
            // set_filter invalidates the old Rust batch and discovery together.
            // A separately queued cancel could otherwise stop the new query.
            localAIRequest = UUID(); localAITask?.cancel(); localAITask = nil
            localAIProgress = nil; localAIStatus = nil
        }
        searchPaused = false
        var request: [String: Any] = ["type": "set_filter", "query": query, "side": side, "ai_search": aiSearch]
        if let networkOnly { request["network_only"] = networkOnly; request["remember_network"] = remembered }
        if let showAllResults { request["show_all_results"] = showAllResults }
        command(request) { [weak self] success in
            if success, let self, self.curationActive { self.searchContinuation.start(self.searchContext); self.homeStartedContext = self.searchContext }
            completion?(success)
        }
    }
    func selectResultView(showAll: Bool) {
        let useAI = !showAll && !snapshot.query.isEmpty && aiSearchEnabled
        filter(query: snapshot.query, side: snapshot.side, aiSearch: useAI, showAllResults: showAll) { success in
            if success && useAI && self.snapshot.aiSearch { self.runAI(type: "curate") }
        }
    }
    func searchAI(query: String, side: String) {
        filter(query: query, side: side, aiSearch: true) { success in if success { self.searchContinuation.start(self.searchContext); self.runAI(type: "curate") } }
    }
    func save(_ listing: MarketListing) { command(["type": "save", "id": listing.id]) }
    func merchantNotice(listingID: String, send: Bool) async throws -> String {
        try Task.checkCancellation()
        guard let app, !demo else { throw CancellationError() }
        let generation = accountGeneration
        let value = try await Task.detached(priority: .utility) {
            try app.merchantNotice(listingId: listingID, send: send)
        }.value
        try Task.checkCancellation()
        guard generation == accountGeneration else { throw CancellationError() }
        return value
    }
    func loadReviews(target: String, product: Bool, refresh: Bool) async throws -> [MarketReview] {
        guard let app else { return [] }
        let generation = accountGeneration
        let raw = try await Task.detached(priority: .utility) { try app.reviews(target: target, product: product, refresh: refresh) }.value
        guard generation == accountGeneration else { throw CancellationError() }
        return try MarketJSON.decoder().decode([MarketReview].self, from: Data(raw.utf8))
    }
    func publishReview(target: String, rating: UInt8, body: String, expectedOwner: String) async throws -> [MarketReview] {
        try Task.checkCancellation()
        guard let app, !demo, snapshot.publicKey == expectedOwner, snapshot.canSign else { throw CancellationError() }
        let generation = accountGeneration
        let raw = try await Task.detached(priority: .userInitiated) { try app.publishReview(target: target, rating: rating, body: body) }.value
        guard generation == accountGeneration else { throw CancellationError() }
        return try MarketJSON.decoder().decode([MarketReview].self, from: Data(raw.utf8))
    }
    func uploadMedia(_ file: PreparedListingFile, expectedOwner: String) async throws -> ListingMediaUpload {
        try Task.checkCancellation()
        guard let app, !demo, snapshot.publicKey == expectedOwner, snapshot.canSign else { throw CancellationError() }
        let generation = accountGeneration
        let raw = try await Task.detached(priority: .userInitiated) {
            try app.uploadMedia(bytes: file.data, name: file.name, mime: file.mime)
        }.value
        guard generation == accountGeneration else { throw CancellationError() }
        return try JSONDecoder().decode(ListingMediaUpload.self, from: Data(raw.utf8))
    }
    /// Locks and uploads one photo. Returns the line that goes into the message.
    func sendPrivatePhoto(_ file: PreparedListingFile, number: Int, expectedOwner: String) async throws -> String {
        guard let app, !demo, snapshot.publicKey == expectedOwner else { throw CancellationError() }
        return try await Task.detached(priority: .userInitiated) { try app.sendPrivatePhoto(bytes: file.data, number: UInt32(number)) }.value
    }
    func openPrivateFile(_ nhash: String) async throws -> Data {
        guard let app, !demo else { throw CancellationError() }
        let owner = snapshot.publicKey
        let data = try await Task.detached(priority: .userInitiated) { try app.openPrivateFile(nhash: nhash) }.value
        guard owner == snapshot.publicKey else { throw CancellationError() }
        return data
    }
    func inBasket(_ listing: MarketListing) -> Bool { snapshot.basket?.contains { $0.items.contains { $0.listing.id == listing.id } } ?? false }
    func addToBasket(_ listing: MarketListing) { command(["type": "add_to_basket", "id": listing.id]) }
    /// Zero removes the line.
    func setBasketQuantity(_ id: String, _ quantity: Int) { command(["type": "set_basket_quantity", "id": id, "quantity": max(0, min(999, quantity))]) }
    /// Completes with the new order's ID, or nil when the request failed.
    func requestBasketOrder(seller: String, note: String, fulfillment: MarketFulfillment?, deliverTo: MarketDeliveryPlace? = nil, completion: @escaping (String?) -> Void) {
        let existing = Set(snapshot.orders.map(\.id))
        var request: [String: Any] = ["type": "request_basket_order", "seller": seller, "note": note]
        request["fulfillment"] = fulfillment?.rawValue
        request["deliver_to"] = try? deliverTo?.projection()
        command(request) { success in
            completion(success ? self.snapshot.orders.first { !existing.contains($0.id) && $0.buyer == self.snapshot.publicKey && $0.seller == seller }?.id ?? "" : nil)
        }
    }
    /// The checkout button explicitly offers to enable escrow when the optional tool is off.
    func startEscrowCheckout(_ open: @escaping () -> Void) {
        guard !demo else { return }
        if snapshot.settings.escrowUi { open(); return }
        var settings = snapshot.settings
        settings.escrowUi = true
        saveSettings(settings, key: "", replaceKey: false) { success in if success { open() } }
    }
    func requestOrder(_ listing: MarketListing, quantity: Int, note: String, fulfillment: MarketFulfillment? = nil, deliverTo: MarketDeliveryPlace? = nil, deliveryRequest: MarketDeliveryRequest? = nil, completion: @escaping (Bool) -> Void) {
        let existing = Set(snapshot.orders.map(\.id))
        var request: [String: Any] = ["type": "request_order", "listing_id": listing.id, "quantity": quantity, "note": note]
        request["fulfillment"] = fulfillment?.rawValue
        request["deliver_to"] = try? deliverTo?.projection()
        do { if let deliveryRequest { request["delivery_request"] = try deliveryRequest.projection() } }
        catch { alert = error.localizedDescription; completion(false); return }
        command(request) { success in
            if success {
                self.bookedAgain = nil
                self.activeOrderID = self.snapshot.orders.first { !existing.contains($0.id) && $0.buyer == self.snapshot.publicKey && $0.items.contains { $0.id == listing.id } }?.id
            }
            completion(success)
        }
    }
    func requestDelivery(sourceOrderID: String, listing: MarketListing, pickup: MarketDeliveryPlace? = nil, destination: MarketDeliveryPlace, note: String, completion: @escaping (Bool) -> Void) {
        let existing = Set(snapshot.orders.map(\.id))
        do {
            var request: [String: Any] = ["type": "request_delivery", "source_order_id": sourceOrderID, "listing_id": listing.id, "note": note, "destination": try destination.projection()]
            if let pickup { request["pickup"] = try pickup.projection() }
            command(request) { success in
                if success { self.activeOrderID = self.snapshot.orders.first { !existing.contains($0.id) && $0.buyer == self.snapshot.publicKey && $0.items.contains { $0.id == listing.id } }?.id }
                completion(success)
            }
        } catch { alert = error.localizedDescription; completion(false) }
    }
    let locationShare = LocationShare()
    func updateOrder(_ id: String, patch: [String: Any], completion: ((Bool) -> Void)? = nil) {
        command(["type": "update_order", "order_id": id, "patch": patch], completion: completion)
    }
    /// The order knows about a payment before the wallet makes it, so its money is never lost sight of.
    func paymentStarted(orderID: String, requestID: String, expectedOwner: String) async throws {
        guard !demo, snapshot.publicKey == expectedOwner else { throw CancellationError() }
        let known = await withCheckedContinuation { continuation in
            command(["type": "payment_started", "order_id": orderID, "request_id": requestID]) { continuation.resume(returning: $0) }
        }
        guard known else { throw NativeWalletProblem(message: alert ?? "There is nothing to pay on this order now.") }
    }
    /// It isn't on its way any more. `over` when nothing of it is left to finish or to bring back.
    func paymentStopped(_ requestID: String, over: Bool) { command(["type": "payment_stopped", "request_id": requestID, "over": over]) }
    /// The money is on its way already, also when its page was closed meanwhile.
    func sendOrderPaymentToken(orderID: String, token: String, expectedOwner: String) async throws {
        guard !demo, snapshot.publicKey == expectedOwner else { throw CancellationError() }
        guard let order = snapshot.orders.first(where: { $0.id == orderID }),
              order.buyer == expectedOwner && order.payment?.status == "requested" || order.returnsMoney(expectedOwner) else { throw NativeWalletProblem(message: "This order changed before your payment reached them. The money is still yours.") }
        let generation = accountGeneration
        let success = await withCheckedContinuation { continuation in
            command(["type": "send_order_payment_token", "order_id": orderID, "token": token]) { continuation.resume(returning: $0) }
        }
        guard generation == accountGeneration else { throw CancellationError() }
        if !success, let alert, alert.hasPrefix("You already ") { self.alert = nil; throw NativeWalletProblem(message: alert) }
        guard success else { throw NativeWalletProblem(message: "Your payment is saved in your wallet but hasn’t been sent yet. Try again, you only pay once." + (alert.map { "\n" + $0 } ?? "")) }
    }
    /// Until the wallet says what came of it, a code that looks used may have been used right here.
    func collectingMoney(_ token: String) { command(["type": "collecting_money", "token": token]) }
    /// What the wallet found out about a payment code from a message: it is here now, or somebody used it.
    func foundMoney(_ token: String, came: UInt64?, orderID: String? = nil) {
        var command: [String: Any] = ["type": "found_money", "token": token, "found": came == nil ? "gone" : "kept"]
        if let came, came > 0 { command["came"] = came }
        if let orderID { command["order_id"] = orderID }
        self.command(command)
    }
    /// Finds out whether money that waits for this seller is still there.
    func checkMoney(_ orderID: String) { command(["type": "check_money", "order_id": orderID]) }
    /// The same for codes this person sent in a chat.
    func checkSent(_ peer: String) { command(["type": "check_sent", "peer": peer]) }
    func archiveOrder(_ order: MarketOrder, completion: ((Bool) -> Void)? = nil) {
        command(["type": "archive_order", "order_id": order.id, "archived": !order.archived], completion: completion)
    }
    func recordListingView(_ listingID: String, dwellMs: UInt64? = nil) {
        guard !listingID.isEmpty else { return }
        var payload: [String: Any] = ["type": "record_listing_view", "id": listingID]
        if let dwellMs, dwellMs >= 4_000 { payload["dwell_ms"] = min(45_000, dwellMs) }
        command(payload)
    }
    func loadVariations(_ listingID: String) {
        guard !listingID.isEmpty else { return }
        command(["type": "load_variations", "id": listingID])
    }
    func closeVariations(_ listingID: String) {
        guard !listingID.isEmpty else { return }
        command(["type": "close_variations", "id": listingID])
    }
    func resetPersonalization() {
        command(["type": "reset_personalization"])
    }
    @discardableResult
    func saveSettings(_ settings: MarketSettings, key: String, replaceKey: Bool = true, expectedAIIntent: Int? = nil, completion: ((Bool) -> Void)? = nil) -> Int? {
        if localAIProgress != nil { cancelLocalAI() }
        do {
            if let expectedAIIntent, expectedAIIntent != aiIntentEpoch { completion?(false); return nil }
            let turningOff = snapshot.settings.ai.enabled && !settings.ai.enabled
            let epoch = turningOff ? aiIntentGate.advance() : expectedAIIntent
            let encoded = try MarketJSON.object(settings)
            let keyUpdate: (account: String, key: String)? = (!demo && replaceKey) ? (SecureStore.aiAccount(settings.ai), key) : nil
            runCommand(["type": "set_settings", "settings": encoded], expectedAIIntent: epoch, urgentPreference: turningOff, aiKeyUpdate: keyUpdate, completion: completion)
            return epoch
        } catch { setAlert(marketErrorMessage(error)); completion?(false); return nil }
    }
    private func offerLocalAIDefault() {
        guard !busy, !initializingLocalAI,
              localAIDefault.shouldOffer(owner: snapshot.publicKey, configured: snapshot.aiConfigured != false, available: appleAIUnavailableReason == nil, editing: aiPreferencesEditing, preview: demo) else { return }
        initializingLocalAI = true
        var settings = snapshot.settings
        settings.ai.enabled = true; settings.ai.provider = "apple"; settings.ai.baseUrl = ""; settings.ai.model = "apple-system"
        saveSettings(settings, key: "", replaceKey: false, expectedAIIntent: aiIntentEpoch) { [weak self] _ in self?.initializingLocalAI = false }
    }
    private var aiTestContext: NativeAITestContext {
        let ai = snapshot.settings.ai
        return NativeAITestContext(account: accountGeneration, epoch: aiIntentEpoch, provider: ai.provider, model: ai.model, endpoint: ai.baseUrl, enabled: ai.enabled)
    }
    @discardableResult private func invalidateAITest() -> Int {
        let revision = aiTestSession.invalidate()
        aiTestTask?.cancel(); aiTestTask = nil
        if aiTestBusy { aiTestBusy = false }
        if aiTestResult != nil { aiTestResult = nil }
        if aiTestError != nil { aiTestError = nil }
        return revision
    }
    func clearAITest() {
        let revision = invalidateAITest(), generation = accountGeneration
        guard let app else { return }
        aiTestBusy = true
        aiPreferenceQueue.async { [weak self] in
            _ = try? app.command(request: "{\"type\":\"check_ai\",\"clear\":true,\"token\":\"\(revision)\"}")
            Task { @MainActor in
                guard let self, self.accountGeneration == generation, self.aiTestSession.revision == revision else { return }
                self.aiTestBusy = false
            }
        }
    }
    func testAI(_ sample: NativeAITestInput) {
        guard !busy, !aiTestBusy, localAITask == nil, localAIProgress == nil else { return }
        let revision = invalidateAITest(), context = aiTestContext
        if let error = sample.validationError { aiTestError = error; return }
        if context.provider == "apple" {
            if let reason = appleAIUnavailableReason { aiTestError = reason; return }
            aiTestBusy = true
            let started = Date()
            aiTestTask = Task { [weak self] in
                do {
                    let matched = try await NativeAITestRunner.run(sample) { try await OnDeviceAI.matches(interests: $0, listing: $1) }
                    guard let self, !Task.isCancelled, self.aiTestSession.accepts(revision, context: context, current: self.aiTestContext) else { return }
                    self.aiTestResult = NativeAITestResult(matched: matched, elapsedMs: UInt64(max(0, Date().timeIntervalSince(started) * 1000)), provider: context.provider, model: context.model, error: nil)
                    self.aiTestBusy = false; self.aiTestTask = nil
                } catch {
                    guard let self, !Task.isCancelled, self.aiTestSession.accepts(revision, context: context, current: self.aiTestContext) else { return }
                    self.aiTestError = OnDeviceAI.failureMessage(error)
                    self.aiTestBusy = false; self.aiTestTask = nil
                }
            }
            return
        }
        guard !demo else { aiTestError = "Preview stays offline. Leave preview to test this provider."; return }
        guard NativeAIReadiness.canEnable(provider: context.provider, model: context.model, endpoint: context.endpoint, localAvailable: false) else { aiTestError = "Choose a model and provider URL before testing."; return }
        guard let app else { aiTestError = "Your profile is not ready."; return }
        let aiAccount = SecureStore.aiAccount(snapshot.settings.ai)
        aiTestBusy = true
        let session = aiTestSession, preferenceQueue = aiPreferenceQueue
        inferenceQueue.async { [weak self] in
            guard session.revision == revision else { return }
            let result: Result<MarketSnapshot, Error> = Result {
                let key: String
                do { key = try SecureStore.read(aiAccount) ?? "" }
                catch { throw SecureStore.StorageError.status(-25293) }
                let request = String(decoding: try JSONSerialization.data(withJSONObject: ["type": "check_ai", "api_key": key, "test": ["query": sample.query, "listing": sample.listing], "token": String(revision), "expected": ["provider": context.provider, "model": context.model, "base_url": context.endpoint, "enabled": context.enabled]]), as: UTF8.self)
                try preferenceQueue.sync {
                    guard session.revision == revision else { throw CancellationError() }
                    _ = try app.command(request: "{\"type\":\"check_ai\",\"clear\":true,\"token\":\"\(revision)\"}")
                }
                return try MarketJSON.decoder().decode(MarketSnapshot.self, from: Data(try app.command(request: request).utf8))
            }
            Task { @MainActor in
                guard let self, self.aiTestSession.accepts(revision, context: context, current: self.aiTestContext) else { return }
                self.aiTestBusy = false
                switch result {
                case .success(let next):
                    self.acceptSnapshot(next)
                    guard self.aiTestSession.accepts(revision, context: context, current: self.aiTestContext) else { return }
                    self.aiTestResult = next.aiTestResult
                    if next.aiTestResult == nil { self.aiTestError = "Test cancelled. Try again when ready." }
                case .failure(let error):
                    if error is SecureStore.StorageError {
                        self.aiTestError = "Could not read the provider key securely."
                    } else {
                        self.aiTestError = marketErrorMessage(error).contains("Stop the current search before testing.") ? "Stop the current search before testing." : "Could not test this provider. Check its settings and try again."
                    }
                }
            }
        }
    }
    private var searchContext: String {
        [String(accountGeneration), String(snapshot.searchGeneration ?? 0), snapshot.publicKey, snapshot.query, snapshot.side, snapshot.settings.ai.provider, snapshot.settings.ai.model, snapshot.settings.ai.baseUrl, String(snapshot.settings.ai.curateFeed), snapshot.settings.ai.interests].joined(separator: "\n")
    }
    private func continueDiscovery() {
        guard !busy, !aiTestBusy, localAITask == nil, localAIProgress == nil,
              !snapshot.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let discovery = snapshot.searchDiscovery, !discovery.loading, discovery.hasMore else { return }
        let unresolved = snapshot.aiSearch && snapshot.listings.contains { $0.externalOrder == nil && $0.relevance == nil }
        let matches = snapshot.aiSearch ? snapshot.listings.filter { $0.matchesSearch }.count : snapshot.listings.count
        if !unresolved && matches < 24 && searchContinuation.claimHistory(searchContext) { command(["type": "continue_search"]) }
    }
    private func continueLocalSearch() {
        guard timer != nil else { return }
        continueDiscovery()
        if browseVisible && homeFilterActive && homeStartedContext != searchContext {
            homeStartedContext = searchContext
            searchPaused = false
            searchContinuation.start(searchContext)
        }
        guard !busy, !aiTestBusy, localAITask == nil, localAIProgress == nil,
              curationActive, !homeFilterActive || browseVisible,
              snapshot.listings.filter({ $0.relevance != nil && $0.matchesSearch }).count < 24,
              !searchPaused else { return }
        let candidates = snapshot.listings.lazy.filter { $0.externalOrder == nil && $0.relevance == nil }.map(\.localSearchRevision)
        let batchSize = snapshot.settings.ai.provider == "apple" ? 24 : 12
        guard searchContinuation.canReview(searchContext, candidates: candidates, batchSize: batchSize) else { return }
        runAI(type: "curate")
    }
    func runAI(type: String) {
        guard !busy else { return }
        if snapshot.settings.ai.provider == "apple" { runOnDeviceAI(check: type == "check_ai"); return }
        let context = searchContext
        let alreadyReviewed = Set(snapshot.listings.filter { $0.relevance != nil }.map(\.localSearchRevision))
        let hadCandidates = snapshot.listings.contains { $0.externalOrder == nil && $0.relevance == nil }
        let keyAccount = demo ? nil : SecureStore.aiAccount(snapshot.settings.ai)
        let request = UUID()
        if type == "curate" { remoteReviewRequest = request }
        runCommand(["type": type, "api_key": ""], aiKeyAccount: keyAccount) { [weak self] success in
            guard let self, type == "curate", self.remoteReviewRequest == request else { return }
            self.remoteReviewRequest = nil
            guard self.searchContext == context else { return }
            let reviewed = self.snapshot.listings.filter { $0.relevance != nil && !alreadyReviewed.contains($0.localSearchRevision) }.map(\.localSearchRevision)
            self.searchContinuation.record(reviewed)
            if !success {
                self.searchContinuation.stop(); self.searchPaused = true
                self.localAIStatus = "Review paused. Use Load more to retry, or Show all to browse."
            } else if !reviewed.isEmpty {
                self.continueLocalSearch()
            } else if hadCandidates {
                self.searchContinuation.stop(); self.searchPaused = true
            }
        }
    }
    func continueSearch() {
        searchPaused = false
        searchContinuation.start(searchContext)
        if curationActive && snapshot.listings.contains(where: { $0.externalOrder == nil && $0.relevance == nil }) {
            runAI(type: "curate"); return
        }
        command(["type": "continue_search"]) { [weak self] success in
            if success, let self, self.curationActive { self.runAI(type: "curate") }
        }
    }
    func cancelSearch() { command(["type": "cancel_search"], urgentPreference: true) }
    func cancelLocalAI() {
        remoteReviewRequest = nil
        cancelSearch()
        searchContinuation.stop()
        searchPaused = true
        localAIRequest = UUID(); localAITask?.cancel(); localAITask = nil; localAIProgress = nil; localAIStatus = nil
        if let batch = snapshot.localCuration { command(["type": "cancel_local_curation", "id": batch.id]) }
    }
    private func runOnDeviceAI(check: Bool) {
        guard !aiTestBusy else { return }
        guard snapshot.settings.ai.enabled else { return }
        guard localAITask == nil, localAIProgress == nil else { return }
        if let reason = appleAIUnavailableReason {
            searchContinuation.stop(); searchPaused = true; localAIStatus = reason
            return
        }
        localAIStatus = nil
        let request = UUID(); localAIRequest = request
        let availabilityCheck = appleAvailability
        if check {
            let started = Date()
            localAIProgress = "Testing on-device model…"
            localAITask = Task { [weak self] in
                defer { if self?.localAIRequest == request { self?.localAIProgress = nil; self?.localAITask = nil } }
                if let reason = await Task.detached(priority: .utility, operation: { availabilityCheck() }).value {
                    guard let self, !Task.isCancelled, self.localAIRequest == request else { return }
                    if self.appleAIUnavailableReason != reason { self.appleAIUnavailableReason = reason }
                    self.searchContinuation.stop(); self.searchPaused = true; self.localAIStatus = reason
                    return
                }
                do {
                    let matched = try await OnDeviceAI.matches(interests: "A bicycle", listing: ["title": "City bicycle", "description": "A working bicycle for sale"])
                    let mismatched = try await OnDeviceAI.matches(interests: "A bicycle", listing: ["title": "Office desk", "description": "Wooden desk for a home office"])
                    guard let self, !Task.isCancelled, self.localAIRequest == request else { return }
                    if matched && !mismatched { self.localAIStatus = String(format: "On-device model ready · %.1f s", Date().timeIntervalSince(started)) }
                    else { self.setAlert("The model ran, but did not pass the relevance check.") }
                } catch { if !Task.isCancelled && self?.localAIRequest == request { self?.setAlert(OnDeviceAI.failureMessage(error) + " All listings remain available in Show all.") } }
            }
            return
        }
        let generation = accountGeneration, offers = listingOffers
        let needsPlan = snapshot.searchPlanPending == true && snapshot.listings.count > 24
        let planGeneration = snapshot.searchGeneration
        let originalQuery = snapshot.query
        let observedTags = snapshot.searchPlanTags ?? []
        localAIProgress = "Understanding your search…"
        localAITask = Task { [weak self] in
            defer { if self?.localAIRequest == request { self?.localAIProgress = nil; self?.localAITask = nil } }
            guard let self else { return }
            if let reason = await Task.detached(priority: .utility, operation: { availabilityCheck() }).value {
                guard !Task.isCancelled, self.localAIRequest == request else { return }
                if self.appleAIUnavailableReason != reason { self.appleAIUnavailableReason = reason }
                self.searchContinuation.stop(); self.searchPaused = true; self.localAIStatus = reason
                return
            }
            var batchID: String?
            do {
                let terms = needsPlan ? await OnDeviceAI.plan(query: originalQuery, observedTags: observedTags) : []
                try Task.checkCancellation()
                guard self.localAIRequest == request, self.accountGeneration == generation,
                      self.snapshot.query == originalQuery, self.snapshot.searchGeneration == planGeneration else { return }
                if needsPlan, let planGeneration {
                    // Planning is optional. A candidate batch can already have locked the plan.
                    _ = await self.localCommand(["type": "apply_search_plan", "generation": planGeneration, "terms": terms])
                    guard self.localAIRequest == request, self.snapshot.query == originalQuery,
                          self.snapshot.searchGeneration == planGeneration, !Task.isCancelled else { return }
                }
                let prepared = await self.localCommand(["type": "begin_local_curation"])
                guard self.localAIRequest == request, self.snapshot.searchGeneration == planGeneration, !Task.isCancelled else { return }
                guard prepared, let batch = self.snapshot.localCuration else {
                    throw OnDeviceAI.Unavailable(message: "Could not start this review.")
                }
                batchID = batch.id
                let started = Date()
                for (index, candidate) in batch.candidates.enumerated() {
                    try Task.checkCancellation()
                    guard Date().timeIntervalSince(started) < 240 else { throw OnDeviceAI.Unavailable(message: "This search took too long.") }
                    guard self.localAIRequest == request, self.accountGeneration == generation,
                          self.snapshot.localCuration?.id == batch.id else { return }
                    self.localAIProgress = "Reviewing \(index + 1) of \(batch.candidates.count)…"
                    let l = candidate.listing
                    let decision: [String: Any]
                    do {
                        let review = try await OnDeviceAI.review(interests: batch.interests, listing: ["title": l.title, "description": String(l.description.prefix(2000)), "side": l.side, "price": l.price, "currency": l.currency, "location": l.location, "category": l.category, "tags": (l.tags ?? []).prefix(24).map { String($0.prefix(60)) }.joined(separator: ", ")], homeFeed: batch.homeFeed == true, offers: offers)
                        decision = ["event_id": candidate.eventId, "show": review.show, "score": review.score, "reason": review.show ? "Matches your search" : "Does not match your search"]
                    } catch where OnDeviceAI.isListingFailure(error) {
                        decision = ["event_id": candidate.eventId, "show": false, "unavailable": true, "reason": "AI review unavailable"]
                    }
                    try Task.checkCancellation()
                    guard self.localAIRequest == request, self.accountGeneration == generation,
                          self.snapshot.localCuration?.id == batch.id else { return }
                    let applied = await self.localCommand(["type": "apply_local_curation", "id": batch.id, "partial": true,
                        "decisions": [decision]])
                    guard applied else { throw OnDeviceAI.Unavailable(message: "This search has changed.") }
                    self.searchContinuation.record([candidate.listing.localSearchRevision])
                }
                if batch.candidates.isEmpty { _ = await self.localCommand(["type": "cancel_local_curation", "id": batch.id]) }
                batchID = nil
            } catch {
                if self.accountGeneration == generation, let batchID {
                    _ = await self.localCommand(["type": "cancel_local_curation", "id": batchID])
                }
                if !Task.isCancelled && self.localAIRequest == request {
                    self.searchContinuation.stop(); self.searchPaused = true
                    self.localAIStatus = OnDeviceAI.failureMessage(error) + " All listings remain available in Show all."
                }
            }
        }
    }
    private func localCommand(_ value: [String: Any]) async -> Bool {
        await withCheckedContinuation { continuation in
            command(value) { continuation.resume(returning: $0) }
        }
    }

    func signIn(secret: String? = nil, signerLink: String? = nil, completion: @escaping (Bool) -> Void) {
        let testRelay = NativeTestStorage.localRelay
        guard !NativeTestStorage.enabled || (testRelay != nil && secret != nil), !demo, !busy else { return }
        setBusy(true); setAlert(nil)
        let relays = testRelay.map { [$0] } ?? snapshot.settings.relays
        let attempt = accountGeneration
        let observer = signerObserver()
        let request = signerLink.map { _ in MarketSignerPairing() }
        pairing = request
        pairingQueue.async { [weak self] in
            do {
                let words = try secret.flatMap { looksLikeRecoveryWords(text: $0) ? try readRecoveryWords(text: $0) : nil }
                let secret = try words.map { try profileSecretFromWords(words: $0) } ?? secret
                let paired: PairedMarketSigner?
                let owner: String
                if let request, let signerLink {
                    let result = try request.pair(connection: signerLink, observer: observer)
                    paired = result
                    owner = result.owner
                } else if let secret {
                    owner = try publicKeyForSecret(secret: secret)
                    paired = nil
                } else { throw CocoaError(.coderInvalidValue) }
                let legacy = try SecureStore.read("identity")
                let usesLegacy = try legacy.map { try publicKeyForSecret(secret: $0) == owner } ?? false
                var bundle = try NativeAccountBundle.load(owner) ?? NativeAccountBundle(ownerPublicKey: owner, ownerSecret: secret, deviceSecret: usesLegacy ? legacy! : generateSecretKey(), authorization: nil, legacy: usesLegacy)
                bundle.ownerSecret = secret
                bundle.remoteSigner = paired?.credential
                // A profile new to this device starts on the servers already chosen here, before
                // its first connection; an existing profile keeps its own. Local only, no relay wait.
                let base = try NativeTestStorage.applicationSupportDirectory().appendingPathComponent("IrisMarket", isDirectory: true)
                if let folder = NativeAccountFolder.seedTarget(base: base, owner: owner, legacy: bundle.legacy) {
                    _ = try seedNewProfileRelays(dataDir: folder.path, relays: relays)
                }
                let saved = bundle
                let servers = String(decoding: try JSONEncoder().encode(relays), as: UTF8.self)
                Task { @MainActor in
                    guard let self, self.accountGeneration == attempt, request == nil || self.pairing === request else { completion(false); return }
                    self.pairingQueue.async { [weak self] in
                        do {
                            if let words { try RecoveryWords.save(words, owner: owner) }
                            try saved.save()
                            try SecureStore.write(owner, account: "active.account")
                            Task { @MainActor in
                                guard let self, self.accountGeneration == attempt, request == nil || self.pairing === request else { completion(false); return }
                                // A profile is usable locally before any server replies.
                                self.pairing = nil; self.signerApprovalURL = nil
                                // Whoever types the key or the words in has them saved already.
                                if secret != nil { ProfileBackupReminder.saved(owner) }
                                self.setBusy(false); self.open()
                                let generation = self.accountGeneration
                                completion(true)
                                let enrollmentObserver = self.signerObserver()
                                self.enrollmentQueue.async { [weak self] in
                                    do {
                                        let proof: String
                                        if let credential = saved.remoteSigner {
                                            proof = try registerRemoteIdentityDevice(credential: credential, deviceSecret: saved.deviceSecret, relaysJson: servers, observer: enrollmentObserver)
                                        } else if let secret {
                                            proof = try registerIdentityDevice(ownerSecret: secret, deviceSecret: saved.deviceSecret, relaysJson: servers)
                                        } else { return }
                                        let updated: Bool
                                        do {
                                            guard try SecureStore.read("active.account") == owner,
                                                  var current = try NativeAccountBundle.load(owner),
                                                  current.deviceSecret == saved.deviceSecret else { return }
                                            current.authorization = proof
                                            try current.save()
                                            updated = true
                                        } catch {
                                            updated = false
                                        }
                                        Task { @MainActor in
                                            guard let self, self.accountGeneration == generation else { return }
                                            if updated {
                                                self.signerApprovalURL = nil
                                                // The core's isolated owner-roster stream verifies the
                                                // published proof. Never force messagingReady in the UI.
                                                self.refreshSnapshot()
                                            } else {
                                                self.setAlert("Your profile is ready, but device approval could not be saved. Sign in again to retry.")
                                            }
                                        }
                                    } catch {
                                        let isActive = (try? SecureStore.read("active.account")) == owner
                                        Task { @MainActor in
                                            guard let self, self.accountGeneration == generation, isActive else { return }
                                            self.setAlert("Your profile is ready. Private messaging is waiting for device approval; sign in again to retry.")
                                        }
                                    }
                                }
                            }
                        } catch {
                            Task { @MainActor in
                                guard let self, self.accountGeneration == attempt, request == nil || self.pairing === request else { completion(false); return }
                                self.pairing = nil; self.signerApprovalURL = nil; self.setBusy(false); self.setAlert(marketErrorMessage(error)); completion(false)
                            }
                        }
                    }
                }
            } catch {
                Task { @MainActor in
                    guard let self, self.accountGeneration == attempt, request == nil || self.pairing === request else { completion(false); return }
                    self.pairing = nil; self.signerApprovalURL = nil; self.setBusy(false); self.setAlert(marketErrorMessage(error)); completion(false)
                }
            }
        }
    }
    func beginDeviceLink() {
        guard !NativeTestStorage.enabled, !demo, !busy else { return }
        setBusy(true); setAlert(nil)
        deviceLinkQueue.async { [weak self] in
            do {
                let secret = try SecureStore.read("device-link.secret") ?? generateSecretKey()
                let link = try MarketDeviceLink(deviceSecret: secret, restoredBootstrap: SecureStore.read("device-link.bootstrap"), approvalRelay: "wss://temp.iris.to")
                try SecureStore.write(secret, account: "device-link.secret")
                try SecureStore.write(link.bootstrap(), account: "device-link.bootstrap")
                let url = try link.invitation()
                Task { @MainActor in self?.deviceLink = link; self?.linkingSecret = secret; self?.deviceLinkURL = url; self?.setBusy(false) }
            } catch { Task { @MainActor in self?.setBusy(false); self?.setAlert(marketErrorMessage(error)) } }
        }
    }
    func pollDeviceLink() {
        guard !NativeTestStorage.enabled, !linkPolling, let link = deviceLink, let secret = linkingSecret, deviceLinkURL != nil else { return }
        linkPolling = true
        deviceLinkQueue.async { [weak self] in
            do {
                let base = try NativeTestStorage.applicationSupportDirectory().appendingPathComponent("IrisMarket/accounts", isDirectory: true)
                let approval = try link.poll(accountRoot: base.path)
                try SecureStore.write(link.bootstrap(), account: "device-link.bootstrap")
                if let raw = approval, let result = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any], let owner = result["owner_public_key"] as? String, let proof = result["authorization"] {
                    let authorization = String(decoding: try JSONSerialization.data(withJSONObject: proof), as: UTF8.self)
                    let bundle = NativeAccountBundle(ownerPublicKey: owner, ownerSecret: nil, deviceSecret: secret, authorization: authorization, legacy: false)
                    Task { @MainActor in
                        guard let self else { return }
                        guard self.deviceLink === link, self.deviceLinkURL != nil else { self.linkPolling = false; return }
                        self.deviceLinkQueue.async { [weak self] in
                            do {
                                try bundle.save()
                                try SecureStore.write(owner, account: "active.account")
                                try SecureStore.remove("device-link.secret")
                                try SecureStore.remove("device-link.bootstrap")
                                Task { @MainActor in
                                    guard let self else { return }
                                    self.linkPolling = false
                                    guard self.deviceLink === link, self.deviceLinkURL != nil else { return }
                                    self.deviceLinkURL = nil; self.deviceLink = nil; self.linkingSecret = nil; self.open()
                                }
                            } catch {
                                Task { @MainActor in
                                    guard let self else { return }
                                    self.linkPolling = false
                                    self.setAlert(marketErrorMessage(error))
                                }
                            }
                        }
                    }
                } else { Task { @MainActor in self?.linkPolling = false } }
            } catch { Task { @MainActor in self?.linkPolling = false; self?.setAlert(marketErrorMessage(error)) } }
        }
    }
    func closeDeviceLink() { deviceLinkURL = nil; deviceLink = nil; linkingSecret = nil }

    func consumePushRoute() { pushRoute = nil }
    /// Shows who else offers this, after the one they booked cancelled.
    func findOther(_ words: String) { activeOrderID = nil; lookFor = words }
    /// Opens the same driver's or courier's listing again. False when they stopped offering it.
    func bookAgain(_ order: MarketOrder) -> Bool {
        guard let id = order.items.first?.id, let listing = snapshot.listings.first(where: { $0.id == id && $0.status == "active" }) else { return false }
        bookedAgain = order.id; activeOrderID = nil; openNext = listing
        return true
    }
    /// The finished order to go back to when nothing was booked again.
    func leaveBooking() -> String? { defer { bookedAgain = nil }; return bookedAgain }
    /// What is known of the trip that a form is for.
    func tripBefore(_ listing: MarketListing) -> (trip: MarketDeliveryRequest?, note: String?) {
        if let again = snapshot.orders.first(where: { $0.id == bookedAgain && $0.items.first?.id == listing.id }) { return (again.deliveryRequest, nil) }
        return (snapshot.used?.trip, snapshot.used?.note)
    }
    func setActivePushContext(peerID:String?,threadID:String?) { activePushPeerID = peerID; activePushThreadID = threadID }
    #if os(iOS)
    private func pushFingerprint() -> PushSyncFingerprint {
        var hasher = Hasher()
        for conv in snapshot.conversations {
            hasher.combine(conv.id)
            hasher.combine(conv.messages.count)
        }
        return PushSyncFingerprint(
            owner: snapshot.publicKey,
            enabled: pushEnabled,
            messagingReady: snapshot.messagingReady,
            profileNameRequired: snapshot.profileNameRequired == true,
            token: MarketPushDelegate.token,
            invite: snapshot.invite,
            conversationCount: snapshot.conversations.count,
            conversationSummaryHash: hasher.finalize(),
            orderCount: snapshot.orders.count
        )
    }
    #endif
    func syncPush(force: Bool = false) {
        guard !NativeTestStorage.enabled else { return }
        #if os(iOS)
        guard NativePushStorage.configured, !demo, ready, let app, !snapshot.publicKey.isEmpty else { return }
        let owner = snapshot.publicKey, generation = accountGeneration, intent = pushIntent
        let fingerprint = pushFingerprint()
        guard force || fingerprint != lastPushFingerprint else { return }
        let immediate = force || lastPushFingerprint?.token != fingerprint.token || lastPushFingerprint?.enabled != fingerprint.enabled
        lastPushFingerprint = fingerprint
        pushSyncTask?.cancel()
        pushSyncTask = nil
        if !pushEnabled {
            pushSyncSequence += 1
            let sequence = pushSyncSequence
            Task { await pushRuntime.sync(owner: owner, filtersJSON: "{}", enabled: false, token: nil, sequence: sequence) }
            return
        }
        pushSyncTask = Task { @MainActor [weak self] in
            if !immediate {
                do { try await Task.sleep(nanoseconds: 250_000_000) } catch { return }
            }
            guard let self, !Task.isCancelled, self.accountGeneration == generation, self.pushIntent == intent,
                  self.snapshot.publicKey == owner, self.app === app, self.pushEnabled else { return }
            self.pushSyncTask = nil
            self.queue.async { [weak self] in
                guard let filters = try? app.pushSnapshot() else { return }
                Task { @MainActor in
                    guard let self, self.accountGeneration == generation, self.pushIntent == intent,
                          self.snapshot.publicKey == owner, self.app === app else { return }
                    self.pushSyncSequence += 1
                    await self.pushRuntime.sync(owner: owner, filtersJSON: filters, enabled: self.pushEnabled, token: MarketPushDelegate.token, sequence: self.pushSyncSequence)
                }
            }
        }
        #endif
    }
    func setPushEnabled(_ enabled: Bool) {
        #if os(iOS)
        guard !NativeTestStorage.enabled, !demo, ready, !busy, (!enabled || NativePushStorage.configured), snapshot.profileNameRequired != true, let app else { return }
        pushIntent += 1
        let intent = pushIntent, owner = snapshot.publicKey, generation = accountGeneration
        let source = pushPublicDirectory, device = pushDeviceSecret
        if !enabled {
            if pushEnabled { pushEnabled = false }
            UserDefaults.standard.set(false, forKey: "market.notifications.\(snapshot.publicKey)")
            queue.async { NativePushCredentials.remove() }
            command(["type": "set_push_enabled", "enabled": false])
            syncPush(force: true)
            return
        }
        Task {
            let allowed = (try? await UNUserNotificationCenter.current().requestAuthorization(options:[.alert,.badge,.sound])) == true
            guard self.pushIntent == intent, self.accountGeneration == generation, self.snapshot.publicKey == owner, self.app === app else { return }
            guard allowed else { self.setAlert("Allow notifications in system settings to receive private updates."); return }
            guard let source, let device else { return }
            setBusy(true)
            queue.async { [weak self = self] in
                do {
                    app.shutdown()
                    let shared = try NativePushStorage.migrate(from:source,owner:owner)
                    try NativePushCredentials(owner:owner,deviceSecret:device,directory:shared.path).save()
                    Task { @MainActor in
                        guard let self, self.accountGeneration == generation, self.pushIntent == intent else { return }
                        UserDefaults.standard.set(true,forKey:"market.notifications.\(owner)")
                        if self.pushEnabled { self.pushEnabled = false }
                        self.open()
                    }
                } catch {
                    Task { @MainActor in guard let self, self.accountGeneration == generation else { return }; self.open(); self.setAlert("Notifications could not be enabled. Your messages were preserved.") }
                }
            }
        }
        #endif
    }
    @discardableResult func receivePush(_ payload: String, tapped: Bool = false, presenting: Bool = false) async -> Bool {
        guard !demo, pushEnabled, let app else { return false }
        let generation = accountGeneration, owner = snapshot.publicKey
        let prepared: (NativePushResolution, MarketSnapshot?)? = await withCheckedContinuation { continuation in
            queue.async {
                guard let credentials = NativePushCredentials.read(),credentials.owner == owner else { continuation.resume(returning:nil); return }
                let replay = NativePushPendingFile.appendAndContext(owner:owner,payload:payload) ?? payload
                let raw = resolvePushPreview(dataDir:credentials.directory,ownerPublicKey:credentials.owner,deviceSecret:credentials.deviceSecret,payload:replay)
                guard let resolution = try? JSONDecoder().decode(NativePushResolution.self,from:Data(raw.utf8)) else { continuation.resume(returning:nil); return }
                for previous in NativePushPendingFile.drain(owner:owner) { try? app.ingestPushPayload(payload:previous) }
                try? app.ingestPushPayload(payload:payload)
                let next = (try? app.snapshot()).flatMap { try? MarketJSON.decoder().decode(MarketSnapshot.self,from:Data($0.utf8)) }
                continuation.resume(returning:(resolution,next))
            }
        }
        guard generation == accountGeneration, owner == snapshot.publicKey, let (resolution,next) = prepared else { return false }
        if let next { acceptSnapshot(next) }
        if tapped {
            // The extension's authenticated route remains usable after ingestion consumed the envelope.
            if let route = resolution.route { pushRoute = route }
            else if let object = try? JSONSerialization.jsonObject(with:Data(payload.utf8)) as? [String:Any],let id = object["market_message_id"] as? String {
                // Route hints from the transport are used only to look up authenticated local messages.
                for thread in snapshot.conversations {
                    if let message = thread.messages.first(where:{$0.id == id}) {
                        pushRoute = NativePushRoute(peerID:thread.id,threadID:message.context?.threadId,orderID:message.orderId ?? message.context?.orderId); break
                    }
                }
            }
        }
        let canonicalKey = resolution.orderID.map { "order:\($0)" } ?? resolution.threadID.map { "thread:\($0)" } ?? "general"
        let active = activePushPeerID == resolution.peerID && (activePushThreadID == "*" || activePushThreadID == canonicalKey)
        if resolution.show && !active && presenting { command(["type":"mark_notifications_presented","event_ids":[resolution.notificationID]]) }
        return resolution.show && !active
    }

}


struct NativeAccountBundle: Codable {
    var ownerPublicKey: String
    var ownerSecret: String?
    var deviceSecret: String
    var authorization: String?
    var legacy: Bool
    var remoteSigner: String?
    static func load(_ owner: String) throws -> NativeAccountBundle? {
        guard let value = try SecureStore.read("account.\(owner)") else { return nil }
        return try JSONDecoder().decode(Self.self, from: Data(value.utf8))
    }
    func save() throws { try SecureStore.write(String(decoding: JSONEncoder().encode(self), as: UTF8.self), account: "account.\(ownerPublicKey)") }
}

extension MarketStore {
    /// An open order shows its updates, so they are no longer new in Messages either.
    func readOrderUpdates(_ orderID: String) {
        guard ready, !demo else { return }
        // Also those of a courier, who writes in another conversation.
        let messages = snapshot.conversations.lazy.flatMap(\.messages)
        var ids: [String] = []
        for message in messages where message.orderId == orderID && message.update == true && message.unread == true {
            if !orderUpdatesRead.contains(message.id) {
                ids.append(message.id)
                if ids.count == 256 { break }
            }
        }
        guard !ids.isEmpty else { return }
        orderUpdatesRead.formUnion(ids)
        command(["type": "mark_messages_read", "message_ids": ids]) { [weak self] success in if !success { self?.orderUpdatesRead.subtract(ids) } }
    }
}
extension MarketStore {
    /// Whether to ask this person to save their key.
    /// Offered once with somebody's orders; the switch in Profile stays.
    var offersNotifications: Bool {
        #if os(iOS)
        return NativePushStorage.configured && !NativeTestStorage.enabled && !demo && ready && !pushEnabled && snapshot.profileNameRequired != true && !UserDefaults.standard.bool(forKey: "market.notificationOffer." + snapshot.publicKey)
        #else
        return false
        #endif
    }
    func declineNotifications() { objectWillChange.send(); UserDefaults.standard.set(true, forKey: "market.notificationOffer." + snapshot.publicKey) }
    var asksForBackup: Bool { ProfileBackupReminder.due(snapshot.publicKey) && hasBackupKey }
    /// Somebody is set up here, or already has money or orders, so another profile would take their place.
    func isProfileInUse(hasWallet: Bool) -> Bool { !demo && ready && (snapshot.profileNameRequired != true || !snapshot.orders.isEmpty || hasWallet) }
    /// Leaving this profile now would lose it: only this device has its key.
    func isOnlyKeyHere(hasWallet: Bool) -> Bool { isProfileInUse(hasWallet: hasWallet) && !ProfileBackupReminder.isSaved(snapshot.publicKey) && hasBackupKey }
    /// This profile's own key for a backup the person asks for. Nil when a signer or another device keeps it.
    func profileBackupKey() throws -> String? {
        guard !demo, ready else { return nil }
        let owner = snapshot.publicKey
        if try SecureStore.read("active.account") == owner, let bundle = try NativeAccountBundle.load(owner) { return try bundle.ownerSecret.map { try secretKeyBackup(secret: $0) } }
        guard let secret = try SecureStore.read("identity"), try publicKeyForSecret(secret: secret) == owner else { return nil }
        return try secretKeyBackup(secret: secret)
    }
    func loadProfileBackupKey() async throws -> String? {
        guard !demo, ready else { return nil }
        let owner = snapshot.publicKey
        return try await Task.detached(priority: .userInitiated) {
            if try SecureStore.read("active.account") == owner, let bundle = try NativeAccountBundle.load(owner) {
                return try bundle.ownerSecret.map { try secretKeyBackup(secret: $0) }
            }
            guard let secret = try SecureStore.read("identity"), try publicKeyForSecret(secret: secret) == owner else { return nil }
            return try secretKeyBackup(secret: secret)
        }.value
    }
    /// Called only after the user explicitly opens the independent money wallet. Runs off `@MainActor`.
    func loadWalletCredentials(importedSeed: String? = nil) async throws -> WalletCredentials.Material {
        guard !demo, ready else { throw WalletCredentials.Failure.invalidIdentity }
        let owner = snapshot.publicKey
        return try await Task.detached(priority: .userInitiated) {
            try WalletCredentials.loadOrCreate(owner: owner, device: WalletCredentials.device(of: owner), importedSeed: importedSeed)
        }.value
    }
    /// Whether this profile already has a wallet on this device. Runs off `@MainActor`.
    func checkHasWallet() async throws -> Bool {
        guard !demo, ready else { return false }
        let owner = snapshot.publicKey
        return try await Task.detached(priority: .userInitiated) {
            let device = try WalletCredentials.device(of: owner)
            let base = try NativeTestStorage.applicationSupportDirectory().appendingPathComponent("IrisMarket/wallets", isDirectory: true)
            return try walletHasData(baseDir: base.path, ownerPublicKey: owner, devicePublicKey: device)
        }.value
    }
}

extension MarketStore {
    func escrowRead(_ method: String, value: String, owner: String, refresh: Bool = false, tradeId: String = "") async throws -> String {
        guard let app, !demo, snapshot.publicKey == owner else { throw CancellationError() }
        let generation = accountGeneration
        let result = try await Task.detached(priority: .userInitiated) {
            switch method {
            case "records": return try app.tradeSteps()
            case "listing": return try app.tradeListing(id:value, refresh:refresh)
            case "certificate": return try app.escrowProvider(key:value, tradeId:tradeId)
            case "price": return try app.escrowPrice(provider:value)
            default: throw CancellationError()
            }
        }.value
        guard generation == accountGeneration else { throw CancellationError() }
        return result
    }
}


private final class MarketSignerObserver: SignerApproval, @unchecked Sendable {
    let callback: @MainActor @Sendable (String) -> Void
    init(_ callback: @escaping @MainActor @Sendable (String) -> Void) { self.callback = callback }
    func showApproval(url: String) { Task { @MainActor in callback(url) } }
}
