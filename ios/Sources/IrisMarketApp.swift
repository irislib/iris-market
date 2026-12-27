import SwiftUI

@main
struct IrisMarketApp: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor(MarketPushDelegate.self) private var pushDelegate
    #endif
    @State private var preferredLanguages = Locale.preferredLanguages
    @AppStorage("market.appearance") private var appearance = "system"
    @AppStorage(MarketLanguages.automaticKey) private var translationAutomatic = false
    @AppStorage(MarketLanguages.targetKey) private var translationTarget = ""
    @AppStorage(MarketLanguages.readingKey) private var translationReading = "system"
    @StateObject private var store = MarketStore(demo: ProcessInfo.processInfo.arguments.contains("--demo"))
    @Environment(\.scenePhase) private var phase
    #if DEBUG && os(macOS)
    init() { MarketUpdateHarness.startWhenLaunched() }
    #endif
    var body: some Scene {
        let translationPreferences = MarketTranslationPreferences.resolve(
            preferredLanguages: preferredLanguages,
            target: translationTarget,
            reading: translationReading,
            automatic: translationAutomatic,
            demo: store.demo
        )
        WindowGroup("Iris Market") {
            MarketRootView().environmentObject(store).dynamicTypeSize(...DynamicTypeSize.accessibility2).marketKeyboardDismissal().preferredColorScheme(MarketAppearance(rawValue: appearance)?.colorScheme).tint(MarketTheme.green).marketWindowFrame()
                .environment(\.marketPreferredLanguages, preferredLanguages)
                .environment(\.marketDemoMode, store.demo)
                .environment(\.marketTranslationPreferences, translationPreferences)
                .onReceive(NotificationCenter.default.publisher(for: NSLocale.currentLocaleDidChangeNotification)) { _ in
                    preferredLanguages = Locale.preferredLanguages
                    MarketTranslationStateCache.shared.clear()
                    Task { await MarketLanguageWorker.shared.invalidateAvailability() }
                }
                .onChange(of: phase) { value in
                    if value == .active {
                        preferredLanguages = Locale.preferredLanguages
                        store.startPolling()
                        #if os(macOS)
                        MarketUpdateModel.shared.checkIfDue(preview: store.demo)
                        #endif
                    } else {
                        #if os(macOS)
                        store.rest()
                        #else
                        if store.locationShare.order == nil { store.stopPolling() } else { store.rest() }
                        #endif
                    }
                }
                #if os(macOS)
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in store.startPolling() }
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in
                    if NSApplication.shared.isHidden || !NSApplication.shared.windows.contains(where: { $0.isVisible && !$0.isMiniaturized }) {
                        if store.locationShare.order == nil { store.stopPolling() } else { store.rest() }
                    } else {
                        store.rest()
                    }
                }
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.didHideNotification)) { _ in
                    if store.locationShare.order == nil { store.stopPolling() } else { store.rest() }
                }
                .onReceive(NotificationCenter.default.publisher(for: NSApplication.didUnhideNotification)) { _ in
                    if NSApplication.shared.isActive { store.startPolling() } else { store.rest() }
                }
                .onReceive(NotificationCenter.default.publisher(for: NSWindow.didMiniaturizeNotification)) { _ in
                    if !NSApplication.shared.windows.contains(where: { $0.isVisible && !$0.isMiniaturized }) {
                        if store.locationShare.order == nil { store.stopPolling() } else { store.rest() }
                    }
                }
                .onReceive(NotificationCenter.default.publisher(for: NSWindow.didDeminiaturizeNotification)) { _ in
                    if NSApplication.shared.isActive { store.startPolling() } else { store.rest() }
                }
                .onChange(of: store.waitingForMe + store.unreadThreads) { NSApplication.shared.dockTile.badgeLabel = $0 > 0 ? String($0) : nil }
                .task { MarketUpdateModel.shared.checkIfDue(preview: store.demo) }
                #endif
        }
        #if os(macOS)
        .defaultSize(width: 1000, height: 760)
        .windowResizability(.contentMinSize)
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandGroup(after: .toolbar) {
                DisplayCurrencyPicker(store: store).pickerStyle(.menu)
            }
        }
        #endif
    }
}
